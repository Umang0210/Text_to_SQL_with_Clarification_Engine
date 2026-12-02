from datetime import datetime, timezone
import logging
import time
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware

from .clarification import apply_answers, questions_for
from .config import settings
from .ingestion import ingest_file
from .gemini import GeminiUnavailable, gemini
from .models import ConnectionCreate, ConnectionResponse, DatasetResponse, MessageRequest, QueryResponse, ValidationResponse
from .schema import discover_schema, dialect_for, execute_read_only
from .sql import generate_sql, validate_sql
from .store import Dataset, store
from .results import interpret_result
from .orchestration import understand_intent

logger = logging.getLogger(__name__)
app = FastAPI(title="QueryMind API", version="0.1.0")
app.add_middleware(CORSMiddleware, allow_origins=[origin.strip() for origin in settings.cors_allowed_origins.split(",")], allow_credentials=True, allow_methods=["*"], allow_headers=["*"])


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/connections", response_model=ConnectionResponse)
def create_connection(payload: ConnectionCreate) -> ConnectionResponse:
    connection = store.add_connection(payload.name, payload.url, dialect_for(payload.url))
    return ConnectionResponse(id=connection["id"], name=connection["name"], dialect=connection["dialect"])


@app.get("/connections")
def list_connections() -> list[ConnectionResponse]:
    return [ConnectionResponse(id=item["id"], name=item["name"], dialect=item["dialect"]) for item in store.connections.values()]


@app.post("/datasets/upload", response_model=DatasetResponse)
async def upload_dataset(file: UploadFile = File(...), sheets: str | None = Form(None)) -> DatasetResponse:
    try:
        content = await file.read()
        selected = [item.strip() for item in sheets.split(",") if item.strip()] if sheets else None
        result = ingest_file(file.filename or "dataset", content, selected)
    except (ValueError, OSError) as error:
        raise HTTPException(400, str(error)) from error
    dataset = store.add_connection(Path(file.filename or "dataset").stem, result["url"], "sqlite")
    dataset_record = Dataset(
        result["id"], dataset["id"], dataset["name"], file.filename or "dataset", result["url"], result["size_bytes"], datetime.now(timezone.utc), result["metadata"]
    )
    store.datasets[result["id"]] = dataset_record
    store.active_dataset_id = result["id"]
    return _dataset_response(dataset_record)


@app.get("/datasets")
def list_datasets() -> list[DatasetResponse]:
    return [_dataset_response(dataset) for dataset in store.datasets.values()]


def _dataset_response(dataset: Any) -> DatasetResponse:
    metadata = dataset.metadata
    return DatasetResponse(id=dataset.id, connection_id=dataset.connection_id, name=dataset.name, filename=dataset.filename, size_bytes=dataset.size_bytes, uploaded_at=dataset.uploaded_at, tables=metadata["tables"], preview=metadata["preview"], duplicate_rows=metadata["duplicate_rows"], potential_primary_keys=metadata["potential_primary_keys"])


@app.post("/datasets/{dataset_id}/activate")
def activate_dataset(dataset_id: str) -> DatasetResponse:
    dataset = store.datasets.get(dataset_id)
    if not dataset:
        raise HTTPException(404, "Dataset not found")
    store.active_dataset_id = dataset_id
    return _dataset_response(dataset)


def _connection(connection_id: str) -> dict[str, str]:
    connection = store.connections.get(connection_id)
    if not connection:
        raise HTTPException(404, "Connection not found")
    return connection


@app.get("/connections/{connection_id}/schema")
def get_schema(connection_id: str) -> list[dict[str, Any]]:
    return discover_schema(_connection(connection_id)["url"])


@app.post("/conversations")
def create_conversation(connection_id: str) -> dict[str, str]:
    _connection(connection_id)
    conversation = store.create_conversation(connection_id)
    return {"id": conversation.id}


@app.post("/conversations/{conversation_id}/messages", response_model=QueryResponse)
def send_message(request: Request, conversation_id: str, payload: MessageRequest) -> QueryResponse:
    request_id = request.headers.get("x-request-id") or str(uuid4())
    started = time.perf_counter()
    deadline = started + settings.query_deadline_seconds
    def stage(name: str) -> None:
        logger.info("query_stage request_id=%s stage=%s duration_ms=%.1f", request_id, name, (time.perf_counter() - started) * 1000)
    def check_deadline(name: str) -> None:
        if time.perf_counter() >= deadline:
            logger.error("query_deadline_exceeded request_id=%s stage=%s", request_id, name)
            raise HTTPException(504, f"Query deadline expired during {name}.")

    conversation = store.conversations.get(conversation_id)
    if not conversation:
        raise HTTPException(404, "Conversation not found")
    conversation.messages.append({"role": "user", "content": payload.content})
    connection = _connection(conversation.connection_id)
    check_deadline("schema")
    try:
        schema = discover_schema(connection["url"])
        stage("schema")
    except Exception as error:
        logger.exception("query_failed request_id=%s stage=schema", request_id)
        raise HTTPException(503, f"Schema retrieval failed: {error}") from error
    try:
        intent = understand_intent(payload.content, schema, conversation.intent)
    except GeminiUnavailable as error:
        logger.exception("query_failed request_id=%s stage=intent", request_id)
        raise HTTPException(503, str(error)) from error
    stage("intent")
    conversation.intent = intent
    check_deadline("clarification")
    try:
        questions = questions_for(intent)
    except GeminiUnavailable as error:
        logger.exception("query_failed request_id=%s stage=clarification", request_id)
        raise HTTPException(503, str(error)) from error
    now = datetime.now(timezone.utc)
    if questions:
        conversation.pending_questions = questions
        return QueryResponse(status="clarification_required", conversation_id=conversation_id, message="I found a specific ambiguity that changes the result.", questions=questions, created_at=now, dataset_name=connection["name"])
    try:
        sql = generate_sql(intent, schema)
    except GeminiUnavailable as error:
        logger.exception("query_failed request_id=%s stage=sql_generation", request_id)
        raise HTTPException(503, str(error)) from error
    stage("sql_generation")
    check_deadline("validation")
    valid, normalized, errors = validate_sql(sql, schema, settings.max_rows)
    if not valid or not normalized:
        logger.warning("query_failed request_id=%s stage=sql_validation errors=%s", request_id, errors)
        raise HTTPException(422, {"errors": errors})
    try:
        columns, rows = execute_read_only(connection["url"], normalized, settings.max_rows)
    except Exception as error:
        store.add_query(conversation_id, payload.content, normalized, "failed")
        logger.exception("query_failed request_id=%s stage=execution sql=%s", request_id, normalized)
        if "timeout" in str(error).lower() or "locked" in str(error).lower():
            raise HTTPException(504, f"Query execution timed out: {error}") from error
        raise HTTPException(422, f"Query execution failed: {error}") from error
    stage("execution")
    store.add_query(conversation_id, payload.content, normalized, "success")
    if (deadline - time.perf_counter()) < settings.gemini_timeout_seconds:
        explanation = f"Returned {len(rows)} row(s) from {connection['name']}."
    else:
        explanation = interpret_result(normalized, rows[:50], connection["name"])
    stage("complete")
    return QueryResponse(status="completed", conversation_id=conversation_id, message="Query completed.", sql=normalized, columns=columns, rows=rows, explanation=explanation, created_at=now, dataset_name=connection["name"], validation_status="valid")


@app.post("/conversations/{conversation_id}/clarifications", response_model=QueryResponse)
def answer_clarification(request: Request, conversation_id: str, answers: dict[str, str]) -> QueryResponse:
    conversation = store.conversations.get(conversation_id)
    if not conversation:
        raise HTTPException(404, "Conversation not found")
    conversation.intent = apply_answers(conversation.intent or {}, answers)
    return send_message(request, conversation_id, MessageRequest(content=conversation.intent.get("request", "")))


@app.post("/sql/validate", response_model=ValidationResponse)
def validate_endpoint(connection_id: str, sql: str) -> ValidationResponse:
    schema = get_schema(connection_id)
    valid, normalized, errors = validate_sql(sql, schema, settings.max_rows)
    return ValidationResponse(valid=valid, normalized_sql=normalized, errors=errors)


@app.get("/queries/history")
def query_history() -> list[dict[str, Any]]:
    return [record.__dict__ for record in reversed(store.queries)]


@app.get("/dashboard")
def dashboard_metrics() -> dict[str, Any]:
    datasets = list(store.datasets.values())
    tables = sum(len(dataset.metadata.get("tables", [])) for dataset in datasets)
    records = sum(sum(table.get("row_count", 0) for table in dataset.metadata.get("tables", [])) for dataset in datasets)
    avg_size = round(sum(dataset.size_bytes for dataset in datasets) / len(datasets)) if datasets else 0
    total_queries = len(store.queries)
    successful = sum(1 for query in store.queries if query.status == "success")
    failed = total_queries - successful
    activity_map: dict[str, int] = {}
    for query in store.queries:
        day = query.created_at.date().isoformat()
        activity_map[day] = activity_map.get(day, 0) + 1
    return {
        "datasets": len(datasets),
        "tables": tables,
        "records": records,
        "totalRecords": records,
        "averageDatasetSize": avg_size,
        "queries": total_queries,
        "successfulQueries": successful,
        "failedQueries": failed,
        "queryActivity": [{"date": day, "count": count} for day, count in sorted(activity_map.items())],
    }
