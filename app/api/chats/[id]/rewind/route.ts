import { rewindChatToMessage } from "@/src/server";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
	const { id } = await ctx.params;
	const body = (await req.json().catch(() => null)) as { messageId?: unknown } | null;
	const messageId = typeof body?.messageId === "string" ? body.messageId.trim() : "";
	if (!messageId) {
		return Response.json({ error: "messageId is required" }, { status: 400 });
	}
	const outcome = await rewindChatToMessage(id, messageId);
	if (!outcome.ok) {
		return Response.json(
			{ error: outcome.error, code: outcome.code, ...("jobIds" in outcome && outcome.jobIds ? { jobIds: outcome.jobIds } : {}) },
			{ status: outcome.status },
		);
	}
	return Response.json(outcome);
}
