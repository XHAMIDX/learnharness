/**
 * Tests for the unified persistent PDF text store, Vision transcription
 * persistence, direct conversation PDF tools, compaction-proof PDF outlines,
 * Notes Import integration, and Expert Questioning Rigor settings/prompts.
 *
 * Isolated under a dedicated temp HOME + LH_DATA_DIR before importing config
 * or store adapters so the real repo data directory is never touched.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";
import type { HeadlessApi } from "../src/agent/subagents/headless.ts";
import { tinyPdf } from "./helpers/tiny-pdf.ts";

const TMP_ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lh-pdf-store-rigor-")));
const TMP_HOME = path.join(TMP_ROOT, "home");
const TMP_DATA = path.join(TMP_ROOT, "data");
const TMP_AUTH = path.join(TMP_ROOT, "auth.json");
fs.mkdirSync(TMP_HOME, { recursive: true });
fs.mkdirSync(TMP_DATA, { recursive: true });
fs.writeFileSync(TMP_AUTH, "{}");

process.env.HOME = TMP_HOME;
process.env.USERPROFILE = TMP_HOME;
process.env.LH_DATA_DIR = TMP_DATA;
process.env.LH_AUTH_FILE = TMP_AUTH;

const { PATHS } = await import("../config.ts");
const {
	buildCompactionPrompt,
	extractOutlineFromPages,
	newUserMessage,
	pdfSourcesToText,
	resolveSessionRigor,
	 resolveSettings,
	sanitizeUserSettings,
	sessionHasSourceMaterial,
	toLlmMessages,
} = await import("../src/core/index.ts");
const { stores } = await import("../src/server/stores.ts");
const { ensureCompacted } = await import("../src/server/compaction.ts");
const { parseAgentSettingsBody, parseSettingsBody } = await import("../src/server/settings-body.ts");
const { ensurePdfFileStored, hashPdfBytes } = await import("../src/agent/subagents/pdf-ops.ts");
const { runPdfReaderAgent } = await import("../src/agent/subagents/pdf-reader.ts");
const { createPdfStoreTools } = await import("../src/agent/tools/pdf-store.ts");
const { createProberTools, createTeacherTools } = await import("../src/agent/tools.ts");
const { practiceTools } = await import("../src/agent/tools/practice.ts");
const {
	composeInstructions,
	createPracticeAgent,
	createProberAgent,
	createTeacherAgent,
} = await import("../src/agent/teacher-agent.ts");
const { composeRigor } = await import("../components/settings/agent-section.tsx");
const { POST: importNotesPost } = await import("../app/api/graph/import/route.ts");
const { extraction } = await import("../src/server/index.ts");

after(() => {
	fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const PNG_1PX = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
	0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
	0x42, 0x60, 0x82,
]);

function fauxEngine(steps: FauxResponseStep[] = []): PiEngine {
	const faux = createFauxCore({ tokenSize: { min: 32, max: 32 } });
	if (steps.length > 0) faux.setResponses(steps);
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

function fakeHeadless(): HeadlessApi {
	return {
		available: () => true,
		unavailableReason: () => null,
		runDemo: async () => {
			throw new Error("unused");
		},
		renderSvg: async () => {
			throw new Error("unused");
		},
		renderPdfPages: async (_pdfPath, pages) => pages.map((page) => ({ page, png: PNG_1PX })),
	};
}

describe("Unified PdfStore: deterministic extraction, deduplication & Vision transcriptions", () => {
	it("extracts all pages + headings once, deduplicates by SHA-256 across paths, and preserves Vision transcriptions", async () => {
		assert.equal(PATHS.pdfStore, path.join(TMP_DATA, "pdf-store"));
		const pdfBytes = tinyPdf([
			{
				runs: [
					{ text: "Chapter 1: Spectral Graph Theory", x: 72, y: 720, size: 22 },
					{ text: "The normalized Laplacian eigenvalues lie in [0, 2].", x: 72, y: 680, size: 11 },
				],
			},
			{
				runs: [
					{ text: "Cheeger Inequality Proof", x: 72, y: 720, size: 18 },
					{ text: "If G is disconnected, lambda_2 equals zero exactly.", x: 72, y: 680, size: 11 },
				],
			},
			{ image: true },
		]);

		const pathA = path.join(TMP_HOME, "papers", "spectral.pdf");
		const pathB = path.join(TMP_HOME, "backup", "spectral-copy.pdf");
		fs.mkdirSync(path.dirname(pathA), { recursive: true });
		fs.mkdirSync(path.dirname(pathB), { recursive: true });
		fs.writeFileSync(pathA, pdfBytes);
		fs.writeFileSync(pathB, pdfBytes);

		const manifestA = await ensurePdfFileStored(pathA, stores.pdfStore);
		assert.equal(manifestA.docId, hashPdfBytes(pdfBytes));
		assert.equal(manifestA.pageCount, 3);
		assert.equal(manifestA.title, "Chapter 1: Spectral Graph Theory");
		assert.ok(manifestA.outline.some((o) => o.page === 1 && o.title.includes("Spectral Graph Theory")));
		assert.ok(manifestA.outline.some((o) => o.page === 2 && o.title.includes("Cheeger Inequality Proof")));
		assert.equal(manifestA.pages[2]?.kind, "image-only");

		const page1 = stores.pdfStore.getPage(manifestA.docId, 1);
		assert.ok(page1);
		assert.match(page1.markdown, /normalized Laplacian eigenvalues/);

		// Save a Vision transcription on image-only page 3 via runPdfReaderAgent
		const readerEngine = fauxEngine([
			fauxAssistantMessage([fauxToolCall("pdf_info", {}, { id: "c_info" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("pdf_render", { pages: "3", dpi: 150 }, { id: "c_render" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"pdf_save_page_notes",
						{
							page: 3,
							notes: "Theorem 3.4 (Cheeger bound): $$\\frac{h(G)^2}{2} \\le \\lambda_2 \\le 2h(G)$$ where $h(G)$ is the conductance.",
						},
						{ id: "c_save" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("Cheeger bound connects conductance to lambda_2 (p. 3). Pages consulted: 3")]),
		]);

		let storedCallbackDocId = "";
		const readerRes = await runPdfReaderAgent(
			{ path: "~/papers/spectral.pdf", question: "Transcribe page 3 formula" },
			{
				engine: readerEngine,
				headless: fakeHeadless(),
				pdfStore: stores.pdfStore,
				onStored: (m) => {
					storedCallbackDocId = m.docId;
				},
			},
		);
		assert.equal(storedCallbackDocId, manifestA.docId);
		assert.deepEqual(readerRes.pagesRead, [3]);

		const page3 = stores.pdfStore.getPage(manifestA.docId, 3);
		assert.ok(page3?.visionNotes);
		assert.match(page3.visionNotes!, /Cheeger bound/);
		assert.equal(stores.pdfStore.getManifest(manifestA.docId)?.pages[2]?.hasVisionNotes, true);

		// Re-ingesting identical bytes from a second path preserves existing Vision notes
		const manifestB = await ensurePdfFileStored(pathB, stores.pdfStore);
		assert.equal(manifestB.docId, manifestA.docId);
		assert.deepEqual(manifestB.paths, [pathA, pathB]);
		assert.match(stores.pdfStore.getPage(manifestA.docId, 3)?.visionNotes ?? "", /Cheeger bound/);
	});

	it("direct tools (pdf_outline, pdf_read_pages, pdf_text_search) attach PDF to session and search both text + Vision notes", async () => {
		const chat = stores.chatStore.createChat("Spectral session");
		const tools = createPdfStoreTools({
			chatId: chat.id,
			chatStore: stores.chatStore,
			pdfStore: stores.pdfStore,
		});

		const outlineOut = await tools.pdf_outline!.execute("t1", { path: "papers/spectral.pdf" });
		const outlineText = (outlineOut.content[0] as { text: string }).text;
		assert.match(outlineText, /Title: Chapter 1: Spectral Graph Theory/);
		assert.match(outlineText, /\[p\. 2\] Cheeger Inequality Proof/);
		assert.match(outlineText, /Vision-transcribed pages already stored: 3/);

		// Verify attachment landed on ChatRecord.pdfSources
		const updatedChat = stores.chatStore.getChat(chat.id);
		assert.equal(updatedChat?.pdfSources?.length, 1);
		assert.equal(updatedChat?.pdfSources?.[0]?.pageCount, 3);

		// Read exact pages (including Vision transcription on page 3)
		const readOut = await tools.pdf_read_pages!.execute("t2", { path: "papers/spectral.pdf", pages: "2-3" });
		const readText = (readOut.content[0] as { text: string }).text;
		assert.match(readText, /--- Page 2 ---/);
		assert.match(readText, /lambda_2 equals zero exactly/);
		assert.match(readText, /\[Vision transcription — Page 3\]/);
		assert.match(readText, /conductance/);

		// Search hits both deterministic text (p.2) and Vision transcription (p.3)
		const searchOut = await tools.pdf_text_search!.execute("t3", {
			path: "papers/spectral.pdf",
			query: "conductance|disconnected",
		});
		const searchText = (searchOut.content[0] as { text: string }).text;
		assert.match(searchText, /=== Page 2,/);
		assert.match(searchText, /=== Page 3,/);
	});

	it("registers direct PDF store tools across Prober, Teacher, and Practice, and respects tools.pdf=false", () => {
		const chat = stores.chatStore.createChat("Registry check");
		const proberOn = createProberTools({
			chatId: chat.id,
			chatStore: stores.chatStore,
			jobStore: stores.jobStore,
			pdfStore: stores.pdfStore,
			deliver: () => {},
			spawn: () => {},
		});
		const teacherOn = createTeacherTools({
			chatId: chat.id,
			chatStore: stores.chatStore,
			jobStore: stores.jobStore,
			pdfStore: stores.pdfStore,
			spawn: () => {},
		});
		const practiceOn = practiceTools({
			chatId: chat.id,
			chatStore: stores.chatStore,
			pdfStore: stores.pdfStore,
		});
		for (const registry of [proberOn, teacherOn, practiceOn]) {
			assert.ok(registry.pdf_outline);
			assert.ok(registry.pdf_read_pages);
			assert.ok(registry.pdf_text_search);
		}

		const teacherPdfOff = createTeacherTools(
			{
				chatId: chat.id,
				chatStore: stores.chatStore,
				jobStore: stores.jobStore,
				pdfStore: stores.pdfStore,
				spawn: () => {},
			},
			{ pdf: false },
		);
		assert.equal(teacherPdfOff.pdf, undefined);
		assert.equal(teacherPdfOff.pdf_outline, undefined);
		assert.equal(teacherPdfOff.pdf_read_pages, undefined);
		assert.equal(teacherPdfOff.pdf_text_search, undefined);
	});

	it("Notes Import (/api/graph/import) persists imported PDFs into PdfStore too", async () => {
		const origImport = extraction.importNotes;
		extraction.importNotes = async () => ({ nodes: 1, chains: 0 });
		try {
			const bytes = tinyPdf([
				{
					runs: [
						{ text: "Measure Theory Notes", x: 72, y: 720, size: 20 },
						{ text: "Dominated convergence requires an integrable dominating function.", x: 72, y: 680, size: 11 },
					],
				},
			]);
			const docId = hashPdfBytes(bytes);
			const form = new FormData();
			form.append("files", new File([bytes], "measure-theory.pdf"));
			const res = await importNotesPost(
				new Request("http://localhost/api/graph/import", { method: "POST", body: form }),
			);
			assert.equal(res.status, 200);
			const body = (await res.json()) as { results: Array<{ ok: boolean }> };
			assert.equal(body.results[0]?.ok, true);

			const manifest = stores.pdfStore.getManifest(docId);
			assert.ok(manifest, "Notes import persisted PDF manifest in PdfStore");
			assert.ok(manifest.paths.includes("measure-theory.pdf"));
			assert.match(stores.pdfStore.getPage(docId, 1)?.markdown ?? "", /Dominated convergence/);
		} finally {
			extraction.importNotes = origImport;
		}
	});
});

describe("Compaction preservation of session PDF outlines", () => {
	it("preserves attached PDF paths and page outlines inside the compaction marker even when the summarizer omits them", async () => {
		const chat = stores.chatStore.createChat("Long PDF session");
		const pdfBytes = tinyPdf([
			{
				runs: [
					{ text: " Convex Optimization ", x: 72, y: 720, size: 22 },
					{ text: "Slater condition guarantees strong duality.", x: 72, y: 680, size: 11 },
				],
			},
		]);
		const pdfPath = path.join(TMP_HOME, "convex-opt.pdf");
		fs.writeFileSync(pdfPath, pdfBytes);
		const manifest = await ensurePdfFileStored(pdfPath, stores.pdfStore);
		stores.chatStore.attachPdfSource?.(chat.id, {
			docId: manifest.docId,
			path: pdfPath,
			title: manifest.title,
			pageCount: manifest.pageCount,
			attachedAt: new Date().toISOString(),
		});

		// Build a transcript over threshold (>35k tokens, while recent tail keeps ~20k)
		const bigEarly = newUserMessage("Early discussion ".repeat(8_000));
		const recentKeep = newUserMessage("Recent discussion ".repeat(6_000));
		stores.chatStore.saveMessages(chat.id, [bigEarly, recentKeep]);

		let capturedPrompt = "";
		await ensureCompacted(
			{
				chatStore: stores.chatStore,
				pdfStore: stores.pdfStore,
				engine: fauxEngine(),
				modelId: "faux:test",
				kind: "teach",
				thresholdTokens: 25_000,
				systemPromptTokens: 1_000,
				summarize: async (prompt) => {
					capturedPrompt = prompt;
					// Simulate an LLM summary that forgot to repeat the file path:
					return {
						summary: "## The learner's understanding\nUnderstands weak duality.",
						usage: {
							input: 100,
							output: 50,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 150,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					};
				},
			},
			chat.id,
		);

		assert.ok(capturedPrompt.includes(pdfPath), "buildCompactionPrompt includes attached PDF path");
		assert.ok(capturedPrompt.includes("Convex Optimization"), "buildCompactionPrompt includes outline title");

		const afterCompact = stores.chatStore.getChat(chat.id)!;
		const llmMessages = toLlmMessages(afterCompact.messages);
		const summaryProjected = JSON.stringify(llmMessages[0]);
		assert.ok(
			summaryProjected.includes(pdfPath),
			"compaction head deterministically retains exact PDF path for post-compaction pdf_read_pages calls",
		);
		assert.ok(summaryProjected.includes("Convex Optimization"));
	});
});

describe("Questioning Rigor settings & Expert prompt doctrine", () => {
	it("validates, sanitizes, and resolves rigor ('auto' promotes PDFs/sources to 'expert', respects explicit overrides)", () => {
		// Default resolution
		assert.equal(resolveSettings(null).agent.rigor, "auto");
		assert.equal(
			resolveSessionRigor({ hasSources: false }),
			"standard",
			"auto without sources stays standard",
		);
		assert.equal(
			resolveSessionRigor({ hasSources: true }),
			"expert",
			"auto with PDFs/sources promotes to expert",
		);
		assert.equal(
			resolveSessionRigor({ globalRigor: "expert", hasSources: false }),
			"expert",
			"global expert applies without sources",
		);
		assert.equal(
			resolveSessionRigor({ globalRigor: "expert", chatRigor: "standard", hasSources: true }),
			"standard",
			"per-session standard overrides global expert even with PDFs",
		);

		// Source detection on Turn 1 when learner mentions a .pdf path
		assert.equal(
			sessionHasSourceMaterial({
				messages: [newUserMessage("Teach me ~/papers/attention-is-all-you-need.pdf")],
			}),
			true,
		);
		assert.equal(
			sessionHasSourceMaterial({
				messages: [newUserMessage("Teach me basic Python loops")],
			}),
			false,
		);

		// Body parsers & sanitizer
		const okAgent = parseAgentSettingsBody({ rigor: "expert" });
		assert.equal(okAgent.ok, true);
		if (okAgent.ok) assert.equal(okAgent.settings.rigor, "expert");
		assert.equal(parseAgentSettingsBody({ rigor: "brutal" }).ok, false);

		const okChat = parseSettingsBody({ rigor: "standard" });
		assert.equal(okChat.ok, true);
		if (okChat.ok) assert.equal(okChat.settings.rigor, "standard");
		assert.equal(parseSettingsBody({ rigor: 123 }).ok, false);

		const sanitized = sanitizeUserSettings({ version: 1, agent: { rigor: "invalid" } });
		assert.equal(sanitized?.agent?.rigor, undefined);
		assert.equal(resolveSettings(sanitized).agent.rigor, "auto");

		// UI composer helper
		assert.deepEqual(composeRigor({ workerRequestConcurrency: 8 }, "expert"), {
			workerRequestConcurrency: 8,
			rigor: "expert",
		});
		assert.deepEqual(composeRigor({ workerRequestConcurrency: 8, rigor: "expert" }, "auto"), {
			workerRequestConcurrency: 8,
		});
	});

	it("composes Expert Rigor & Persistent PDF Store doctrine into Prober, Teacher, and Practice agents", () => {
		const outline = extractOutlineFromPages([{ page: 4, markdown: "# Theorem 2.1: Martingale Convergence" }]);
		const sourcesText = pdfSourcesToText(
			[
				{
					docId: "a".repeat(64),
					path: "/home/learner/martingales.pdf",
					title: "Martingales",
					pageCount: 12,
					attachedAt: "2026-12-10T00:00:00Z",
				},
			],
			() => ({
				docId: "a".repeat(64),
				title: "Martingales",
				paths: ["/home/learner/martingales.pdf"],
				fileSize: 1024,
				pageCount: 12,
				meanTextLength: 900,
				outline,
				pages: [],
				createdAt: "2026-12-10T00:00:00Z",
				updatedAt: "2026-12-10T00:00:00Z",
			}),
		);

		for (const kind of ["prober", "teacher", "practice"] as const) {
			const prompt = composeInstructions(kind, undefined, {
				rigor: "expert",
				pdfToolsEnabled: true,
				pdfSourcesText: sourcesText,
			});
			assert.match(prompt, /Persistent PDF text store/);
			assert.match(prompt, /pdf_read_pages/);
			assert.match(prompt, /Theorem 2\.1: Martingale Convergence/);
			assert.match(prompt, /Expert Rigor Mode/);
			assert.match(prompt, /Read-before-asking & exact citation enforcement/);
			assert.match(prompt, /Edge cases, boundary conditions & broken-premise scenarios/);
			assert.match(prompt, /Cross-section synthesis & novel transfer/);
			assert.match(prompt, /Adversarial distractors & derivation-heavy checks/);
		}

		// Standard mode without extra options stays byte-identical to pure base prompt
		assert.doesNotMatch(composeInstructions("teacher"), /Expert Rigor Mode/);

		// Agent constructors inject the composed systemPrompt into state.systemPrompt
		const chat = stores.chatStore.createChat("Agent build test");
		const teacher = createTeacherAgent(
			{ chatId: chat.id, chatStore: stores.chatStore, jobStore: stores.jobStore, pdfStore: stores.pdfStore, spawn: () => {} },
			{ engine: fauxEngine(), rigor: "expert", pdfToolsEnabled: true, pdfSourcesText: sourcesText },
		);
		const prober = createProberAgent(
			{ chatId: chat.id, chatStore: stores.chatStore, jobStore: stores.jobStore, pdfStore: stores.pdfStore, deliver: () => {}, spawn: () => {} },
			{ engine: fauxEngine(), rigor: "expert", pdfToolsEnabled: true },
		);
		const practice = createPracticeAgent(
			{ chatId: chat.id, chatStore: stores.chatStore, pdfStore: stores.pdfStore },
			{ engine: fauxEngine(), rigor: "expert", pdfToolsEnabled: true },
		);
		assert.match(teacher.state.systemPrompt, /Expert Rigor Mode/);
		assert.match(prober.state.systemPrompt, /Expert Rigor Mode/);
		assert.match(practice.state.systemPrompt, /Expert Rigor Mode/);
	});
});
