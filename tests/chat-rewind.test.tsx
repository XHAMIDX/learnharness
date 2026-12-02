import React from "react";
(globalThis as { React?: typeof React }).React = React;
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHTML } from "linkedom";
import { RewindDialogBody } from "../components/rewind-dialog.tsx";
import {
	planTreeAtTruncateIndex,
	pruneOrphanedSideChats,
	resolveRewindSlice,
	type LhMessage,
	type PlanTree,
	type SideChatThread,
} from "../src/core/index.ts";
import { beginTurn, endTurn, rewindChatToMessage } from "../src/server/index.ts";
import { chatStore } from "../src/store/chats.ts";
import { POST as rewindPost } from "../app/api/chats/[id]/rewind/route.ts";

function userMsg(id: string, text: string, withImage = false): LhMessage {
	return {
		id,
		role: "user",
		timestamp: 1000,
		content: withImage
			? [
					{ type: "text", text },
					{ type: "image", data: "AA==", mimeType: "image/png" },
			  ]
			: text,
	};
}

function assistantMsg(id: string, text: string): LhMessage {
	return {
		id,
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		timestamp: 1001,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		content: [{ type: "text", text }],
	};
}

function planInitResult(id: string, tree: PlanTree): LhMessage {
	return {
		id,
		role: "toolResult",
		toolCallId: `call-${id}`,
		toolName: "plan_init",
		isError: false,
		timestamp: 1002,
		content: [{ type: "text", text: "Plan initialized" }],
		details: { ok: true, tree } as unknown as Extract<LhMessage, { role: "toolResult" }>["details"],
	};
}

function sideThread(id: string, messageId: string): SideChatThread {
	return {
		id,
		open: true,
		createdAt: "2026-12-03T00:00:00.000Z",
		anchor: {
			messageId,
			partId: `${messageId}-t0`,
			blockIndex: 0,
			blockText: "Snippet",
		},
		messages: [
			{ id: `${id}-m1`, role: "user", text: "Why?", at: "2026-12-03T00:00:01.000Z" },
		],
	};
}

describe("chat-rewind pure helpers", () => {
	const treeV1: PlanTree = { nodes: [{ id: "intro", title: "Intro" }], edges: [], version: 1 };
	const treeV2: PlanTree = {
		nodes: [{ id: "intro", title: "Intro" }, { id: "deep", title: "Deep Dive" }],
		edges: [{ from: "intro", to: "deep" }],
		version: 2,
	};

	const history: LhMessage[] = [
		userMsg("u1", "First question"),
		assistantMsg("a1", "Initial answer"),
		planInitResult("tr1", treeV1),
		userMsg("u2", "Follow-up", true),
		assistantMsg("a2", "Second answer"),
		planInitResult("tr2", treeV2),
		userMsg("u3", "Latest prompt"),
		assistantMsg("a3", "Third answer"),
	];

	it("slices cleanly at a user message and extracts text + images", () => {
		const res = resolveRewindSlice(history, "u2");
		assert.equal(res.ok, true);
		if (!res.ok) return;
		assert.equal(res.slice.prefix.map((m) => m.id).join(","), "u1,a1,tr1");
		assert.equal(res.slice.discardedCount, 5);
		assert.equal(res.slice.laterCount, 4);
		assert.equal(res.slice.targetText, "Follow-up");
		assert.equal(res.slice.targetImages.length, 1);
	});

	it("rejects missing and non-user messages", () => {
		assert.deepEqual(resolveRewindSlice(history, "missing-id"), { ok: false, reason: "missing" });
		assert.deepEqual(resolveRewindSlice(history, "a2"), { ok: false, reason: "not_user" });
		assert.deepEqual(resolveRewindSlice(history, "tr1"), { ok: false, reason: "not_user" });
	});

	it("restores the latest surviving plan_init tree or clears to undefined", () => {
		const beforeU2 = history.slice(0, 3);
		assert.deepEqual(planTreeAtTruncateIndex(beforeU2), treeV1);
		assert.equal(planTreeAtTruncateIndex(history.slice(0, 2)), undefined);
	});

	it("prunes orphaned side chats while retaining surviving anchors", () => {
		const surviving = history.slice(0, 3); // u1, a1, tr1
		const threads = [sideThread("s1", "a1"), sideThread("s2", "a2"), sideThread("s3", "a3")];
		const pruned = pruneOrphanedSideChats(threads, surviving);
		assert.equal(pruned.removedCount, 2);
		assert.deepEqual(pruned.threads.map((t) => t.id), ["s1"]);
	});
});

describe("rewindChatToMessage & route", () => {
	const createdChatIds: string[] = [];

	after(() => {
		for (const id of createdChatIds) {
			endTurn(id);
			chatStore.deleteChat(id);
		}
	});

	it("truncates messages, restores earlier tree, prunes orphaned sideChats, and guards active turns", async () => {
		const chat = chatStore.createChat("Rewind Integration Test");
		createdChatIds.push(chat.id);
		const treeV1: PlanTree = { nodes: [{ id: "n1", title: "Node 1" }], edges: [], version: 1 };
		const treeV2: PlanTree = { nodes: [{ id: "n1", title: "Node 1" }, { id: "n2", title: "Node 2" }], edges: [{ from: "n1", to: "n2" }], version: 2 };

		const msgs: LhMessage[] = [
			userMsg("u1", "Hello"),
			assistantMsg("a1", "Hi there"),
			planInitResult("p1", treeV1),
			userMsg("u2", "Tell me more"),
			assistantMsg("a2", "More details"),
			planInitResult("p2", treeV2),
		];
		chatStore.saveMessages(chat.id, msgs);
		chatStore.saveTree(chat.id, treeV2);
		chatStore.updateSideChats(chat.id, () => [sideThread("sc1", "a1"), sideThread("sc2", "a2")]);

		// Active turn blocks rewind with 409 and leaves record untouched.
		assert.equal(beginTurn(chat.id), true);
		try {
			const blocked = await rewindChatToMessage(chat.id, "u2");
			assert.equal(blocked.ok, false);
			if (!blocked.ok) {
				assert.equal(blocked.status, 409);
				assert.equal(blocked.code, "turn_in_flight");
			}
			assert.equal(chatStore.getChat(chat.id)?.messages.length, 6);
		} finally {
			endTurn(chat.id);
		}

		// Rewind via HTTP POST handler to u2.
		const req = new Request(`http://localhost/api/chats/${chat.id}/rewind`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ messageId: "u2" }),
		});
		const res = await rewindPost(req, { params: Promise.resolve({ id: chat.id }) });
		assert.equal(res.status, 200);
		const body = (await res.json()) as { ok: boolean; discardedCount: number; revertedText: string };
		assert.equal(body.ok, true);
		assert.equal(body.discardedCount, 3);
		assert.equal(body.revertedText, "Tell me more");

		const afterU2 = chatStore.getChat(chat.id);
		assert.ok(afterU2);
		assert.deepEqual(afterU2.messages.map((m) => m.id), ["u1", "a1", "p1"]);
		assert.deepEqual(afterU2.tree, treeV1);
		assert.deepEqual(afterU2.sideChats?.map((s) => s.id), ["sc1"]);

		// Rejects non-user message with 400.
		const nonUser = await rewindChatToMessage(chat.id, "a1");
		assert.equal(nonUser.ok, false);
		if (!nonUser.ok) assert.equal(nonUser.status, 400);

		// Rewind to u1 clears record.tree and removes sc1.
		const toStart = await rewindChatToMessage(chat.id, "u1");
		assert.equal(toStart.ok, true);
		const afterU1 = chatStore.getChat(chat.id);
		assert.ok(afterU1);
		assert.equal(afterU1.messages.length, 0);
		assert.equal(afterU1.tree, undefined);
		assert.equal(afterU1.sideChats, undefined);
	});
});

describe("RewindDialogBody SSR", () => {
	it("renders revert copy with later-messages and image notice", () => {
		const html = renderToStaticMarkup(
			<RewindDialogBody mode="revert" hasLater hasImages onClose={() => {}} onConfirm={() => {}} />,
		);
		const doc = parseHTML(`<html><body>${html}</body></html>`).document;
		assert.match(doc.querySelector('[data-testid="rewind-dialog-title"]')?.textContent ?? "", /Revert/);
		assert.match(doc.querySelector('[data-testid="rewind-dialog-line"]')?.textContent ?? "", /Attached images/);
		assert.equal(doc.querySelector('[data-testid="rewind-dialog-confirm"]')?.textContent, "Revert");
	});

	it("renders edit copy and inline error when provided", () => {
		const html = renderToStaticMarkup(
			<RewindDialogBody mode="edit" hasLater error="Turn still running" onClose={() => {}} onConfirm={() => {}} />,
		);
		const doc = parseHTML(`<html><body>${html}</body></html>`).document;
		assert.match(doc.querySelector('[data-testid="rewind-dialog-title"]')?.textContent ?? "", /Edit message/);
		assert.equal(doc.querySelector('[data-testid="rewind-dialog-error"]')?.textContent, "Turn still running");
		assert.equal(doc.querySelector('[data-testid="rewind-dialog-confirm"]')?.textContent, "Save & Resend");
	});
});
