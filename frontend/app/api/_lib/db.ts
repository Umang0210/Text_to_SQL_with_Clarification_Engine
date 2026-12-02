import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";
import type { Dataset, Intent, SchemaTable } from "./types";

const configuredConnectionString = process.env.DATABASE_URL;

class SqlFragment implements Promise<Record<string, unknown>[]> {
  __sqlFragment = true;
  readonly [Symbol.toStringTag] = "Promise";
  constructor(
    public text: string,
    public params: unknown[],
    private _execFn: (text: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] } | Record<string, unknown>[]>,
  ) {}

  private _getPromise(): Promise<Record<string, unknown>[]> {
    return this._execFn(this.text, this.params).then((res) => {
      const rows = Array.isArray(res) ? res : res.rows ?? [];
      return rows as Record<string, unknown>[];
    });
  }

  then<TResult1 = Record<string, unknown>[], TResult2 = never>(
    onfulfilled?: ((value: Record<string, unknown>[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this._getPromise().then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
  ): Promise<Record<string, unknown>[] | TResult> {
    return this._getPromise().catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<Record<string, unknown>[]> {
    return this._getPromise().finally(onfinally);
  }
}

class UnsafeFragment implements Promise<Record<string, unknown>[]> {
  __unsafe = true;
  readonly [Symbol.toStringTag] = "Promise";
  constructor(
    public query: string,
    public values: unknown[] = [],
    private _execFn?: (query: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] } | Record<string, unknown>[]>,
  ) {}

  private _getPromise(): Promise<Record<string, unknown>[]> {
    if (!this._execFn) return Promise.resolve([]);
    return this._execFn(this.query, this.values).then((res) => {
      const rows = Array.isArray(res) ? res : res.rows ?? [];
      return rows as Record<string, unknown>[];
    });
  }

  then<TResult1 = Record<string, unknown>[], TResult2 = never>(
    onfulfilled?: ((value: Record<string, unknown>[]) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this._getPromise().then(onfulfilled, onrejected);
  }

  catch<TResult = never>(
    onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null,
  ): Promise<Record<string, unknown>[] | TResult> {
    return this._getPromise().catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<Record<string, unknown>[]> {
    return this._getPromise().finally(onfinally);
  }
}

class JsonFragment {
  __json = true;
  public value: string;
  constructor(value: unknown) {
    this.value = JSON.stringify(value);
  }
}

function buildQueryAndParams(strings: TemplateStringsArray | string[], values: unknown[]) {
  let text = "";
  const params: unknown[] = [];

  for (let i = 0; i < strings.length; i++) {
    text += strings[i];
    if (i < values.length) {
      const val = values[i];
      if (val && typeof val === "object" && (val as SqlFragment).__sqlFragment) {
        const fragment = val as SqlFragment;
        let fragText = fragment.text;
        if (fragment.params && fragment.params.length > 0) {
          const offset = params.length;
          fragText = fragText.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + offset}`);
          params.push(...fragment.params);
        }
        text += fragText;
      } else if (val && typeof val === "object" && (val as UnsafeFragment).__unsafe) {
        const fragment = val as UnsafeFragment;
        let fragmentQuery = fragment.query;
        if (fragment.values && fragment.values.length > 0) {
          const offset = params.length;
          fragmentQuery = fragmentQuery.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + offset}`);
          params.push(...fragment.values);
        }
        text += fragmentQuery;
      } else if (val && typeof val === "object" && (val as JsonFragment).__json) {
        params.push((val as JsonFragment).value);
        text += `$${params.length}::jsonb`;
      } else {
        params.push(val);
        text += `$${params.length}`;
      }
    }
  }

  return { text, params };
}

export type SqlTransaction = {
  (strings: TemplateStringsArray, ...values: unknown[]): SqlFragment;
  unsafe: (query: string, values?: unknown[]) => UnsafeFragment;
  json: (value: unknown) => JsonFragment;
};

function createPgliteSql(pg: PGlite) {
  const sqlFn = function (strings: TemplateStringsArray, ...values: unknown[]) {
    const { text, params } = buildQueryAndParams(strings, values);
    return new SqlFragment(text, params, (q, v) => pg.query(q, v as unknown[]));
  };

  sqlFn.unsafe = function (query: string, values: unknown[] = []) {
    return new UnsafeFragment(query, values, (q, v) => pg.query(q, v as unknown[]));
  };

  sqlFn.json = function (value: unknown) {
    return new JsonFragment(value);
  };

  sqlFn.begin = async function <T>(callback: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    let output!: T;
    await pg.transaction(async (tx) => {
      const txSql = function (strings: TemplateStringsArray, ...values: unknown[]) {
        const { text, params } = buildQueryAndParams(strings, values);
        return new SqlFragment(text, params, (q, v) => tx.query(q, v as unknown[]));
      };

      txSql.unsafe = function (query: string, values: unknown[] = []) {
        return new UnsafeFragment(query, values, (q, v) => tx.query(q, v as unknown[]));
      };

      txSql.json = sqlFn.json;
      output = await callback(txSql as unknown as SqlTransaction);
    });
    return output;
  };

  return sqlFn;
}

let activeEngine: "postgres" | "pglite" = "pglite";
let pgliteInstance: PGlite | null = null;
let pgliteSqlWrapper: ReturnType<typeof createPgliteSql> | null = null;
let remotePostgresSql: any = null;
let engineInitPromise: Promise<void> | null = null;

function getPgliteSql(): ReturnType<typeof createPgliteSql> {
  if (!pgliteInstance) {
    const storagePath = path.join(process.cwd(), "data", "postgres");
    try {
      fs.mkdirSync(storagePath, { recursive: true });
    } catch {}
    pgliteInstance = new PGlite(storagePath);
    pgliteSqlWrapper = createPgliteSql(pgliteInstance);
  }
  return pgliteSqlWrapper!;
}

async function initEngine(): Promise<void> {
  if (configuredConnectionString && !configuredConnectionString.startsWith("sqlite")) {
    const isLocalhost = /localhost|127\.0\.0\.1/i.test(configuredConnectionString);
    const timeoutSeconds = isLocalhost ? 2 : 10;
    try {
      const client = postgres(configuredConnectionString, {
        max: Number(process.env.DB_POOL_MAX ?? 5),
        prepare: false,
        connect_timeout: timeoutSeconds,
        idle_timeout: 20,
        max_lifetime: 60 * 30,
        connection: { statement_timeout: 10_000 },
      });
      await client`SELECT 1`;
      remotePostgresSql = client;
      activeEngine = "postgres";
      return;
    } catch (error) {
      console.warn("Primary PostgreSQL connection failed; using persistent embedded PostgreSQL (PGlite).", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  activeEngine = "pglite";
  getPgliteSql();
}

function getActiveClient(): any {
  if (activeEngine === "postgres" && remotePostgresSql) {
    return remotePostgresSql;
  }
  return getPgliteSql();
}

export interface SqlClient {
  (strings: TemplateStringsArray, ...values: unknown[]): SqlFragment;
  unsafe(query: string, values?: unknown[]): UnsafeFragment;
  json(value: unknown): JsonFragment;
  begin<T>(callback: (tx: SqlTransaction) => Promise<T>): Promise<T>;
}

export const sql: SqlClient = (function () {
  const sqlFn = function (strings: TemplateStringsArray, ...values: unknown[]) {
    const client = getActiveClient();
    return client(strings, ...values);
  };

  sqlFn.unsafe = function (query: string, values?: unknown[]) {
    const client = getActiveClient();
    return client.unsafe(query, values);
  };

  sqlFn.json = function (value: unknown) {
    const client = getActiveClient();
    return client.json(value);
  };

  sqlFn.begin = async function <T>(callback: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    if (!engineInitPromise) {
      engineInitPromise = initEngine();
    }
    await engineInitPromise;
    const client = getActiveClient();
    return client.begin(callback);
  };

  return sqlFn as SqlClient;
})();

export function databaseErrorDetails(error: unknown) {
  const value = error && typeof error === "object" ? (error as { code?: string; detail?: string; message?: string }) : {};
  return {
    code: value.code,
    detail: String(value.detail ?? value.message ?? "Unknown PostgreSQL error").replace(/postgres(?:ql)?:\/\/[^\s]+/gi, "[redacted connection]"),
  };
}

let databaseReady: Promise<void> | null = null;

export async function ensureDatabase() {
  if (!engineInitPromise) {
    engineInitPromise = initEngine();
  }
  await engineInitPromise;

  if (!databaseReady) {
    databaseReady = (async () => {
      await sql.begin(async (transaction: any) => {
        await transaction`
          CREATE TABLE IF NOT EXISTS querymind_datasets (
            id text PRIMARY KEY,
            connection_id text NOT NULL,
            name text NOT NULL,
            filename text NOT NULL,
            size_bytes integer NOT NULL,
            uploaded_at timestamptz NOT NULL DEFAULT now(),
            metadata jsonb NOT NULL,
            table_names text[] NOT NULL
          )
        `;
        await transaction`
          CREATE TABLE IF NOT EXISTS querymind_conversations (
            id text PRIMARY KEY,
            connection_id text NOT NULL,
            intent jsonb,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
          )
        `;
        await transaction`
          CREATE TABLE IF NOT EXISTS querymind_queries (
            id text PRIMARY KEY,
            conversation_id text NOT NULL,
            request text NOT NULL,
            generated_sql text NOT NULL,
            status text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now()
          )
        `;
        await transaction`ALTER TABLE querymind_datasets ADD COLUMN IF NOT EXISTS metadata jsonb`;
        await transaction`ALTER TABLE querymind_datasets ADD COLUMN IF NOT EXISTS table_names text[]`;
        await transaction`ALTER TABLE querymind_conversations ADD COLUMN IF NOT EXISTS intent jsonb`;
        await transaction`ALTER TABLE querymind_queries ADD COLUMN IF NOT EXISTS status text`;
        await transaction`CREATE INDEX IF NOT EXISTS idx_qm_datasets_connection_id ON querymind_datasets (connection_id)`;
        await transaction`CREATE INDEX IF NOT EXISTS idx_qm_datasets_uploaded_at ON querymind_datasets (uploaded_at DESC)`;
        await transaction`CREATE INDEX IF NOT EXISTS idx_qm_queries_created_at ON querymind_queries (created_at DESC)`;
      });
    })().catch((error) => {
      databaseReady = null;
      throw error;
    });
  }
  await databaseReady;
}

function parseMetadata(value: unknown): Dataset {
  return typeof value === "string" ? JSON.parse(value) : (value as Dataset);
}

function parseIntent(value: unknown): Intent | null {
  if (!value) return null;
  return typeof value === "string" ? JSON.parse(value) : (value as Intent);
}

export async function getDataset(id: string): Promise<Dataset | null> {
  await ensureDatabase();
  const rows = await sql`SELECT * FROM querymind_datasets WHERE id = ${id}`;
  if (!rows[0]) return null;
  return parseMetadata(rows[0].metadata);
}

function datasetTable(dataset: Dataset, table: string) {
  const found = dataset.tables.find((item) => item.table === table);
  if (!found) throw new Error("Table does not belong to this dataset.");
  return found;
}

export async function datasetPreview(
  id: string,
  table: string | undefined,
  page: number,
  pageSize: number,
  search: string,
  sort: string | undefined,
  direction: "asc" | "desc",
) {
  const dataset = await getDataset(id);
  if (!dataset) return null;
  const selected = datasetTable(dataset, table ?? dataset.tables[0]?.table);
  const safePage = Math.max(1, page);
  const safePageSize = Math.max(1, Math.min(pageSize, 100_000));
  const offset = (safePage - 1) * safePageSize;
  const searchValue = `%${search}%`;
  const searchCondition = sql.unsafe(
    selected.columns.map((column) => `CAST(${quotedIdentifier(column.name)} AS text) ILIKE $1`).join(" OR "),
    [searchValue],
  );
  const searchTerms = search ? sql`WHERE ${searchCondition}` : sql``;
  const sortColumn = selected.columns.some((column) => column.name === sort) ? sort : selected.columns[0]?.name;
  const order = direction === "desc" ? sql`DESC` : sql`ASC`;
  const tableIdent = sql.unsafe(quotedIdentifier(selected.table));
  const rowsQuery = sql`
    SELECT * FROM ${tableIdent}
    ${searchTerms}
    ORDER BY ${sql.unsafe(quotedIdentifier(sortColumn ?? "id"))} ${order}
    LIMIT ${safePageSize} OFFSET ${offset}
  `;
  const [rows, countRows] = await Promise.all([
    rowsQuery,
    search
      ? sql`SELECT COUNT(*)::int AS count FROM ${tableIdent} ${searchTerms}`
      : Promise.resolve([{ count: selected.row_count }]),
  ]);
  const totalRows = Number((countRows as Record<string, unknown>[])[0]?.count ?? 0);
  return {
    dataset,
    table: selected,
    columns: selected.columns,
    rows,
    page: safePage,
    page_size: safePageSize,
    total_rows: totalRows,
    total_pages: Math.max(1, Math.ceil(totalRows / safePageSize)),
  };
}

export async function datasetDownload(id: string, tableNameValue?: string) {
  const result = await datasetPreview(id, tableNameValue, 1, 100_000, "", undefined, "asc");
  if (!result) return null;
  const escape = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
  const header = result.columns.map((column) => escape(column.display_name ?? column.name)).join(",");
  const body = (result.rows as Record<string, unknown>[]).map((row) => result.columns.map((column) => escape(row[column.name])).join(",")).join("\r\n");
  return { filename: `${result.dataset.name}-${result.table.table}.csv`, content: `${header}\r\n${body}\r\n` };
}

export async function datasetInsights(id: string, tableNameValue?: string) {
  const dataset = await getDataset(id);
  if (!dataset) return null;
  const selected = datasetTable(dataset, tableNameValue ?? dataset.tables[0]?.table);
  if (!selected.columns.length) {
    return { dataset, table: selected, total_rows: selected.row_count, columns: [] };
  }
  const selectParts = [
    "COUNT(*)::int AS total_values",
    ...selected.columns.flatMap((column, index) => {
      const ident = quotedIdentifier(column.name);
      return [
        `COUNT(*) FILTER (WHERE ${ident} IS NULL)::int AS "c${index}_null"`,
        `COUNT(DISTINCT ${ident})::int AS "c${index}_uniq"`,
      ];
    }),
  ];
  const [stats] = await sql.unsafe(
    `SELECT ${selectParts.join(", ")} FROM ${quotedIdentifier(selected.table)}`,
  );
  const totalValues = Number(stats?.total_values ?? 0);
  const columns = selected.columns.map((column, index) => ({
    name: column.name,
    type: column.type,
    total_values: totalValues,
    null_count: Number(stats?.[`c${index}_null`] ?? 0),
    unique_values: Number(stats?.[`c${index}_uniq`] ?? 0),
  }));
  return { dataset, table: selected, total_rows: selected.row_count, columns };
}

export async function renameDataset(id: string, name: string) {
  await ensureDatabase();
  const rows = await sql`SELECT metadata FROM querymind_datasets WHERE id = ${id}`;
  if (!rows[0]) return null;
  const metadata = { ...parseMetadata(rows[0].metadata), name };
  await sql`UPDATE querymind_datasets SET name = ${name}, metadata = ${sql.json(JSON.parse(JSON.stringify(metadata)))} WHERE id = ${id}`;
  return metadata;
}

export async function deleteDataset(id: string) {
  await ensureDatabase();
  const rows = await sql`SELECT table_names, connection_id FROM querymind_datasets WHERE id = ${id}`;
  if (!rows[0]) return false;
  await sql.begin(async (transaction: any) => {
    for (const table of rows[0].table_names as string[]) {
      await transaction.unsafe(`DROP TABLE IF EXISTS ${quotedIdentifier(table)}`);
    }
    await transaction`DELETE FROM querymind_datasets WHERE id = ${id}`;
    await transaction`DELETE FROM querymind_conversations WHERE connection_id = ${rows[0].connection_id}`;
  });
  return true;
}

export async function getDatasetByConnection(connectionId: string): Promise<Dataset | null> {
  await ensureDatabase();
  const rows = await sql`SELECT * FROM querymind_datasets WHERE connection_id = ${connectionId}`;
  return rows[0] ? parseMetadata(rows[0].metadata) : null;
}

export async function listDatasets(): Promise<Dataset[]> {
  await ensureDatabase();
  const rows = await sql`SELECT metadata FROM querymind_datasets ORDER BY uploaded_at DESC`;
  return rows.map((row: any) => parseMetadata(row.metadata));
}

export async function saveDataset(dataset: Dataset, tableNames: string[]) {
  await ensureDatabase();
  await sql`
    INSERT INTO querymind_datasets (id, connection_id, name, filename, size_bytes, metadata, table_names)
    VALUES (${dataset.id}, ${dataset.connection_id}, ${dataset.name}, ${dataset.filename}, ${dataset.size_bytes}, ${sql.json(JSON.parse(JSON.stringify(dataset)))}, ${tableNames})
  `;
}

export async function saveConversation(id: string, connectionId: string, intent: Intent | null) {
  await ensureDatabase();
  await sql`
    INSERT INTO querymind_conversations (id, connection_id, intent)
    VALUES (${id}, ${connectionId}, ${intent ? sql.json(JSON.parse(JSON.stringify(intent))) : null})
    ON CONFLICT (id) DO UPDATE SET intent = EXCLUDED.intent, updated_at = now()
  `;
}

export async function getConversation(id: string) {
  await ensureDatabase();
  const rows = await sql`SELECT * FROM querymind_conversations WHERE id = ${id}`;
  return rows[0]
    ? {
        id: rows[0].id as string,
        connection_id: rows[0].connection_id as string,
        intent: parseIntent(rows[0].intent),
      }
    : undefined;
}

export async function saveQuery(id: string, conversationId: string, request: string, generatedSql: string, status: string) {
  await ensureDatabase();
  await sql`
    INSERT INTO querymind_queries (id, conversation_id, request, generated_sql, status)
    VALUES (${id}, ${conversationId}, ${request}, ${generatedSql}, ${status})
  `;
}

export async function listQueries() {
  await ensureDatabase();
  return sql`SELECT id, conversation_id, request, generated_sql, status, created_at FROM querymind_queries ORDER BY created_at DESC LIMIT 100`;
}

export async function dashboardStats() {
  await ensureDatabase();
  const [metrics] = await sql`
    WITH dataset_stats AS (
      SELECT
        COUNT(*)::int AS datasets,
        COALESCE(SUM(
          CASE WHEN jsonb_typeof(metadata->'tables') = 'array'
            THEN jsonb_array_length(metadata->'tables')
            ELSE 0
          END
        ), 0)::int AS tables,
        COALESCE(SUM(
          CASE
            WHEN metadata->>'total_rows' ~ '^[0-9]+$' THEN (metadata->>'total_rows')::bigint
            ELSE (
              SELECT COALESCE(SUM((table_item->>'row_count')::bigint), 0)
              FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(metadata->'tables') = 'array'
                  THEN metadata->'tables'
                  ELSE '[]'::jsonb
                END
              ) AS table_item
            )
          END
        ), 0)::bigint AS records,
        COALESCE(ROUND(AVG(size_bytes)), 0)::int AS average_dataset_size
      FROM querymind_datasets
    ),
    query_stats AS (
      SELECT
        COUNT(*)::int AS queries,
        COUNT(*) FILTER (WHERE status = 'success')::int AS successful_queries,
        COUNT(*) FILTER (WHERE status <> 'success')::int AS failed_queries
      FROM querymind_queries
    ),
    activity AS (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('date', query_date, 'count', query_count) ORDER BY query_date), '[]'::jsonb) AS query_activity
      FROM (
        SELECT created_at::date AS query_date, COUNT(*)::int AS query_count
        FROM querymind_queries
        WHERE created_at >= CURRENT_DATE - INTERVAL '13 days'
        GROUP BY created_at::date
      ) daily
    )
    SELECT dataset_stats.datasets, dataset_stats.tables, dataset_stats.records,
      dataset_stats.average_dataset_size, query_stats.queries,
      query_stats.successful_queries, query_stats.failed_queries, activity.query_activity
    FROM dataset_stats CROSS JOIN query_stats CROSS JOIN activity
  `;

  const parsedActivity =
    typeof metrics?.query_activity === "string" ? JSON.parse(metrics.query_activity) : metrics?.query_activity ?? [];

  return {
    datasets: metrics?.datasets ?? 0,
    tables: metrics?.tables ?? 0,
    records: Number(metrics?.records ?? 0),
    totalRecords: Number(metrics?.records ?? 0),
    averageDatasetSize: metrics?.average_dataset_size ?? 0,
    queries: metrics?.queries ?? 0,
    successfulQueries: metrics?.successful_queries ?? 0,
    failedQueries: metrics?.failed_queries ?? 0,
    queryActivity: Array.isArray(parsedActivity) ? parsedActivity : [],
  };
}

export async function databaseHealth() {
  await ensureDatabase();
  await sql`SELECT 1`;
  return {
    configured: true,
    engine: activeEngine,
    poolSize: Number(process.env.DB_POOL_MAX ?? 5),
  };
}

export function quotedIdentifier(identifier: string) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function tableName(datasetId: string, table: string) {
  return `qm_${datasetId.replaceAll("-", "")}_${table.replaceAll(/[^a-zA-Z0-9_]/g, "_").toLowerCase()}`;
}
