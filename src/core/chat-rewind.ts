/**
 * Chat rewind pure helpers — locate a learner text message slice, restore
 * the plan tree from surviving `plan_init` tool results, and prune orphaned
 * side-question threads after truncation.
 */
import type { ImageContent } from "@earendil-works/pi-ai";
import type { SideChatThread } from "./contracts/chat.ts";
import type { PlanToolResult, PlanTree } from "./contracts/plan.ts";
import type { LhMessage } from "./native-messages.ts";

export interface RewindSlice {
	/** 0-based index of the target user message in `messages`. */
	index: number;
	/** Surviving messages strictly before the target user message. */
	prefix: LhMessage[];
	/** Total messages removed (target message + everything after it). */
	discardedCount: number;
	/** Messages strictly after the target user message. */
	laterCount: number;
	/** Plain text content extracted from the target user message. */
	targetText: string;
	/** Inline image attachments carried by the target user message, if any. */
	targetImages: ImageContent[];
}

function readUserParts(message: Extract<LhMessage, { role: "user" }>): { text: string; images: ImageContent[] } {
	if (typeof message.content === "string") {
		return { text: message.content, images: [] };
	}
	const texts: string[] = [];
	const images: ImageContent[] = [];
	for (const part of message.content) {
		if (part.type === "text") texts.push(part.text);
		else if (part.type === "image") images.push({ ...part });
	}
	return { text: texts.join("\n"), images };
}

/**
 * Resolve the truncation boundary at `messageId`.
 * Returns `missing` if no message has that id, `not_user` if the target is
 * not a learner `user` text/image message, or `slice` when valid.
 */
export function resolveRewindSlice(
	messages: readonly LhMessage[],
	messageId: string,
): { ok: true; slice: RewindSlice } | { ok: false; reason: "missing" | "not_user" } {
	const index = messages.findIndex((m) => m.id === messageId);
	if (index < 0) return { ok: false, reason: "missing" };
	const target = messages[index];
	if (!target) return { ok: false, reason: "missing" };
	if (target.role !== "user") return { ok: false, reason: "not_user" };
	const { text, images } = readUserParts(target);
	return {
		ok: true,
		slice: {
			index,
			prefix: messages.slice(0, index),
			discardedCount: messages.length - index,
			laterCount: messages.length - index - 1,
			targetText: text,
			targetImages: images,
		},
	};
}

/**
 * Derive the persisted `record.tree` that corresponds to `survivingMessages`:
 * the latest successful `plan_init` tool result's tree, or `undefined` if no
 * `plan_init` survives.
 */
export function planTreeAtTruncateIndex(survivingMessages: readonly LhMessage[]): PlanTree | undefined {
	for (let i = survivingMessages.length - 1; i >= 0; i--) {
		const msg = survivingMessages[i];
		if (!msg || msg.role !== "toolResult") continue;
		if (msg.toolName !== "plan_init" || msg.isError) continue;
		const details = msg.details as PlanToolResult | undefined;
		if (details?.ok && details.tree) return details.tree;
	}
	return undefined;
}

/**
 * Filter `sideChats` down to threads whose anchor assistant message still
 * exists in `survivingMessages`.
 */
export function pruneOrphanedSideChats(
	threads: readonly SideChatThread[] | undefined,
	survivingMessages: readonly LhMessage[],
): { threads: SideChatThread[]; removedCount: number } {
	if (!threads?.length) return { threads: [], removedCount: 0 };
	const survivingAssistantIds = new Set<string>();
	for (const msg of survivingMessages) {
		if (msg.role === "assistant" && typeof msg.id === "string") {
			survivingAssistantIds.add(msg.id);
		}
	}
	const kept = threads.filter((thread) => survivingAssistantIds.has(thread.anchor.messageId));
	return { threads: kept, removedCount: threads.length - kept.length };
}
