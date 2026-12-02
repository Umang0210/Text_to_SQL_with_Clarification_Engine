import { NextResponse } from "next/server";
import { getConversation, saveConversation } from "../../../_lib/db";
import { processMessage } from "../../../_lib/query";

export const runtime = "nodejs";
export const maxDuration = 30;

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
  try {
    const { id } = await context.params;
    const conversation = await getConversation(id);
    if (!conversation) return NextResponse.json({ detail: "Conversation not found." }, { status: 404 });
    const answers = (await request.json()) as Record<string, string>;
    const remainingMissing = (conversation.intent?.missing_information || []).filter((item) => !(item in answers));
    const intent = { ...(conversation.intent || {}), ...answers, missing_information: remainingMissing };
    await saveConversation(id, conversation.connection_id, intent);
    const requestText = typeof intent.request === "string" ? intent.request : "";
    if (!requestText) return NextResponse.json({ status: "clarification_applied", conversation_id: id, intent });
    return await processMessage(id, requestText, requestId, { skipIntentExtraction: remainingMissing.length === 0 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to apply clarification.";
    console.error("clarification_request_failed", { requestId, message });
    const status = /timeout|timed out/i.test(message) ? 504 : /gemini|api_key/i.test(message) ? 503 : 422;
    return NextResponse.json({ detail: message, request_id: requestId }, { status });
  }
}
