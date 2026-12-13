import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	formatStoredPdfPageForModel,
	type ChatPdfSourceRef,
	type PdfDocumentManifest,
} from "../../core/contracts.ts";
import type { ChatStore, PdfStore } from "../../core/ports.ts";
import { serverExecute } from "../tool-execute.ts";
import { resolveSourcePath } from "./fs-shared.ts";
import {
	ensurePdfFileStored,
	parsePageSpec,
	searchStoredPdf,
} from "../subagents/pdf-ops.ts";

/**
 * Direct synchronous PDF store tools for Prober, Teacher, and Practitioner.
 *
 * Unlike the background `pdf` sub-agent (which inspects pages visually via the
 * Vision slot and returns a short summary brief), these tools extract once,
 * store every page's exact Markdown on disk in PdfStore, attach the source to
 * the session (so its outline survives context compaction), and let the
 * teaching agents search and read exact verbatim pages on demand at any turn.
 */

const READ_PAGES_CHAR_CAP = 32_000;
const SEARCH_HITS_CAP = 50;

export interface PdfStoreToolContext {
	chatId: string;
	chatStore?: Pick<ChatStore, "attachPdfSource">;
	pdfStore: PdfStore;
}

const pdfOutlineInput = Type.Object({
	path: Type.String({
		minLength: 1,
		description: "Path to the learner's PDF file (relative to home or absolute).",
	}),
});

const pdfReadPagesInput = Type.Object({
	path: Type.String({
		minLength: 1,
		description: "Path to the learner's PDF file (relative to home or absolute).",
	}),
	pages: Type.String({
		minLength: 1,
		description:
			"1-based page specification to read verbatim from the stored PDF text, e.g. '1-4', '7,9,12', '3', or 'all'. Read specific page ranges for large PDFs.",
	}),
});

const pdfTextSearchInput = Type.Object({
	path: Type.String({
		minLength: 1,
		description: "Path to the learner's PDF file (relative to home or absolute).",
	}),
	query: Type.String({
		minLength: 1,
		description: "Keyword or regular expression to search across all stored pages (case-insensitive).",
	}),
	literal: Type.Optional(
		Type.Boolean({
			description: "When true, treat query as a literal substring instead of a regex (default: false).",
		}),
	),
	context_lines: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: 8,
			description: "Number of surrounding lines to include around each match (default: 3).",
		}),
	),
});

async function loadAndAttach(
	ctx: PdfStoreToolContext,
	rawPath: string,
	signal?: AbortSignal,
): Promise<{ resolvedPath: string; manifest: PdfDocumentManifest }> {
	const resolvedPath = resolveSourcePath(rawPath);
	const manifest = await ensurePdfFileStored(resolvedPath, ctx.pdfStore, signal);
	const ref: ChatPdfSourceRef = {
		docId: manifest.docId,
		path: resolvedPath,
		title: manifest.title,
		pageCount: manifest.pageCount,
		attachedAt: new Date().toISOString(),
	};
	ctx.chatStore?.attachPdfSource?.(ctx.chatId, ref);
	return { resolvedPath, manifest };
}

export function createPdfStoreTools(ctx: PdfStoreToolContext): Record<string, AgentTool<any>> {
	return {
		pdf_outline: {
			name: "pdf_outline",
			label: "pdf_outline",
			description:
				"Extract (once) and inspect a PDF's stored manifest: total pages, heading-to-page outline (TOC), " +
				"per-page text/math/image signals, and which pages have Vision transcriptions stored. " +
				"Call this first when working with a PDF so you know the exact structure and page numbers.",
			parameters: pdfOutlineInput,
			execute: serverExecute("pdf_outline", pdfOutlineInput, async ({ path: rawPath }, execCtx) => {
				const { resolvedPath, manifest } = await loadAndAttach(ctx, rawPath, execCtx?.signal);
				const flagged = manifest.pages
					.filter((p) => p.mathDensity >= 0.03 || p.imageCount > 0 || p.kind === "image-only")
					.map((p) => p.page);
				const visionSaved = manifest.pages.filter((p) => p.hasVisionNotes).map((p) => p.page);
				const lines: string[] = [
					`Title: ${manifest.title}`,
					`Path: ${resolvedPath}`,
					`Doc ID: ${manifest.docId}`,
					`Pages: ${manifest.pageCount} (mean embedded chars/page: ${manifest.meanTextLength})`,
				];
				if (flagged.length > 0) {
					lines.push(
						`Math/diagram/image-heavy pages: ${flagged.slice(0, 40).join(", ")}${
							flagged.length > 40 ? ` (+${flagged.length - 40} more)` : ""
						}`,
					);
				}
				if (visionSaved.length > 0) {
					lines.push(`Vision-transcribed pages already stored: ${visionSaved.join(", ")}`);
				}
				if (manifest.outline.length > 0) {
					lines.push("", "Outline (headings by page):");
					for (const item of manifest.outline) {
						lines.push(`${"  ".repeat(item.level - 1)}- [p. ${item.page}] ${item.title}`);
					}
				} else {
					lines.push("", "Outline: (no Markdown headings detected; use pdf_text_search or pdf_read_pages)");
				}
				if (manifest.pageCount <= 60) {
					lines.push("", "Per-page triage:");
					for (const p of manifest.pages) {
						lines.push(
							`p.${p.page}: kind=${p.kind} len=${p.textLength} img=${p.imageCount} math=${p.mathDensity.toFixed(2)}${
								p.hasVisionNotes ? " [vision-transcribed]" : ""
							}`,
						);
					}
				}
				return lines.join("\n");
			}),
		},

		pdf_read_pages: {
			name: "pdf_read_pages",
			label: "pdf_read_pages",
			description:
				"Read exact stored Markdown text (plus any saved Vision transcriptions of equations/diagrams) " +
				"from specific pages of a PDF (e.g. '1-4', '12,15', '7'). Always read the exact relevant pages " +
				"before explaining a specific topic or authoring a detailed, challenging question from a PDF.",
			parameters: pdfReadPagesInput,
			execute: serverExecute(
				"pdf_read_pages",
				pdfReadPagesInput,
				async ({ path: rawPath, pages: pageSpec }, execCtx) => {
					const { manifest } = await loadAndAttach(ctx, rawPath, execCtx?.signal);
					const wanted = parsePageSpec(pageSpec, manifest.pageCount);
					if (wanted.length === 0) {
						return `No pages matched "${pageSpec}" (document has ${manifest.pageCount} page(s), 1-${manifest.pageCount}).`;
					}
					const metaByPage = new Map(manifest.pages.map((m) => [m.page, m]));
					const chunks: string[] = [];
					let totalChars = 0;
					let lastIncludedPage = wanted[0]!;

					for (let i = 0; i < wanted.length; i++) {
						const pageNum = wanted[i]!;
						const stored = ctx.pdfStore.getPage(manifest.docId, pageNum) ?? { page: pageNum, markdown: "" };
						const formatted = formatStoredPdfPageForModel(stored, metaByPage.get(pageNum));
						if (chunks.length > 0 && totalChars + formatted.length + 2 > READ_PAGES_CHAR_CAP) {
							const nextPage = pageNum;
							const endPage = wanted.at(-1)!;
							chunks.push(
								`[Output capped at ${READ_PAGES_CHAR_CAP} chars after page ${lastIncludedPage}. ` +
									`Call pdf_read_pages with pages="${nextPage}-${endPage}" to read the remaining exact text.]`,
							);
							return chunks.join("\n\n");
						}
						if (chunks.length === 0 && formatted.length > READ_PAGES_CHAR_CAP) {
							chunks.push(
								`${formatted.slice(0, READ_PAGES_CHAR_CAP)}\n\n[Page ${pageNum} truncated at ${READ_PAGES_CHAR_CAP} chars.]`,
							);
							if (wanted.length > 1) {
								chunks.push(
									`[Call pdf_read_pages with pages="${wanted[1]!}-${wanted.at(-1)!}" to continue.]`,
								);
							}
							return chunks.join("\n\n");
						}
						chunks.push(formatted);
						totalChars += formatted.length + 2;
						lastIncludedPage = pageNum;
					}

					return chunks.join("\n\n");
				},
			),
		},

		pdf_text_search: {
			name: "pdf_text_search",
			label: "pdf_text_search",
			description:
				"Search exact stored text (and saved Vision transcriptions) across all pages of a PDF by keyword or regex. " +
				"Returns matching page numbers, line numbers, and context lines so you can jump straight to pdf_read_pages.",
			parameters: pdfTextSearchInput,
			execute: serverExecute(
				"pdf_text_search",
				pdfTextSearchInput,
				async ({ path: rawPath, query, literal, context_lines }, execCtx) => {
					const { manifest } = await loadAndAttach(ctx, rawPath, execCtx?.signal);
					const { hits } = searchStoredPdf(manifest, ctx.pdfStore, query, {
						literal: Boolean(literal),
						contextLines: context_lines ?? 3,
					});
					if (hits.length === 0) {
						return `No matches for "${query}" across ${manifest.pageCount} stored page(s) of "${manifest.title}".`;
					}
					const shown = hits.slice(0, SEARCH_HITS_CAP);
					const body = shown
						.map((h) => `=== Page ${h.page}, line ${h.line} ===\n${h.context}`)
						.join("\n\n");
					return hits.length > shown.length
						? `${body}\n\n[${hits.length - shown.length} additional matches omitted — narrow the query or read the matching pages with pdf_read_pages.]`
						: body;
				},
			),
		},
	};
}
