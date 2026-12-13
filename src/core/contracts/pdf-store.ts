/**
 * Unified extracted-PDF store contracts — browser-safe types and pure helpers.
 *
 * Every processed PDF (session PDFs and Knowledge Graph notes imports) stores
 * its deterministic per-page Markdown and any on-demand Vision transcriptions
 * under data/pdf-store/<docId>/ so exact text, formulas, definitions, and
 * page outlines remain retrievable across turns, sessions, and compaction.
 */

export interface PdfOutlineItem {
	level: 1 | 2 | 3;
	title: string;
	page: number;
}

export interface PdfStoredPageMeta {
	page: number;
	kind: "text" | "image-only" | "empty";
	textLength: number;
	imageCount: number;
	mathDensity: number;
	hasVisionNotes: boolean;
}

export interface PdfDocumentManifest {
	/** 64-hex SHA-256 digest of the raw PDF bytes. */
	docId: string;
	/** Human-readable title derived from first top heading or filename. */
	title: string;
	/** Source paths / import filenames observed for this document. */
	paths: string[];
	fileSize: number;
	pageCount: number;
	meanTextLength: number;
	outline: PdfOutlineItem[];
	pages: PdfStoredPageMeta[];
	createdAt: string;
	updatedAt: string;
}

export interface PdfStoredPage {
	page: number;
	/** Deterministic Markdown extracted via pdfjs-dist (pdf-markdown.ts). */
	markdown: string;
	/** Optional Vision transcription/notes added when pdfReader inspects math/diagrams/scans. */
	visionNotes?: string;
}

/** Lightweight session-level reference to an attached/read PDF. */
export interface ChatPdfSourceRef {
	docId: string;
	path: string;
	title: string;
	pageCount: number;
	attachedAt: string;
}

export const VISION_NOTES_DIVIDER = "\n\n<!-- LH_VISION_TRANSCRIPTION -->\n\n";
const MAX_OUTLINE_ITEMS = 120;

export function isPdfDocId(docId: string): boolean {
	return /^[a-f0-9]{64}$/.test(docId);
}

/** Extract Markdown headings (#, ##, ###) across converted pages into a navigable TOC. */
export function extractOutlineFromPages(
	pages: ReadonlyArray<{ page: number; markdown: string }>,
): PdfOutlineItem[] {
	const items: PdfOutlineItem[] = [];
	for (const { page, markdown } of pages) {
		if (!markdown) continue;
		for (const rawLine of markdown.split("\n")) {
			const match = /^(#{1,3})\s+(.+)$/.exec(rawLine.trim());
			if (!match) continue;
			const level = match[1]!.length as 1 | 2 | 3;
			const title = match[2]!.trim();
			if (!title || title.length > 150) continue;
			items.push({ level, title, page });
			if (items.length >= MAX_OUTLINE_ITEMS) return items;
		}
	}
	return items;
}

/** Pure filename stem fallback (no node:path so core stays browser-safe). */
export function pdfFilenameStem(filePath: string): string {
	const base = filePath.split(/[/\\]/).filter(Boolean).pop() ?? "document";
	return base.replace(/\.pdf$/i, "").trim() || "document";
}

export function derivePdfTitle(filePath: string, outline: readonly PdfOutlineItem[]): string {
	const primary = outline.find((item) => item.level === 1) ?? outline.find((item) => item.level === 2);
	if (primary && primary.title.length >= 3) return primary.title;
	return pdfFilenameStem(filePath);
}

/** Serialize deterministic page Markdown + optional Vision transcription into one .md file. */
export function serializeStoredPdfPage(markdown: string, visionNotes?: string): string {
	const trimmedVision = visionNotes?.trim();
	if (!trimmedVision) return markdown;
	return `${markdown}${VISION_NOTES_DIVIDER}${trimmedVision}`;
}

/** Parse a stored <page>.md file back into deterministic Markdown + optional Vision notes. */
export function parseStoredPdfPage(page: number, raw: string): PdfStoredPage {
	const idx = raw.indexOf(VISION_NOTES_DIVIDER);
	if (idx === -1) return { page, markdown: raw };
	const markdown = raw.slice(0, idx);
	const visionNotes = raw.slice(idx + VISION_NOTES_DIVIDER.length).trim();
	return visionNotes ? { page, markdown, visionNotes } : { page, markdown };
}

/** Model-facing rendering for one stored page, combining deterministic text and Vision notes. */
export function formatStoredPdfPageForModel(page: PdfStoredPage, meta?: PdfStoredPageMeta): string {
	const parts: string[] = [`--- Page ${page.page} ---`];
	const body = page.markdown.trim();
	if (body) {
		parts.push(body);
	} else if (meta?.kind === "image-only") {
		parts.push("[Image-only page — no embedded text layer; use the `pdf` tool if visual reading is needed and no Vision transcription appears below.]");
	} else {
		parts.push("[Empty page — no embedded text.]");
	}
	if (page.visionNotes?.trim()) {
		parts.push(`[Vision transcription — Page ${page.page}]\n${page.visionNotes.trim()}`);
	}
	return parts.join("\n\n");
}

/** Render a compact, compaction-proof manifest of attached PDFs and their topic-to-page outlines. */
export function pdfSourcesToText(
	sources: readonly ChatPdfSourceRef[] | undefined,
	getManifest?: (docId: string) => PdfDocumentManifest | null,
): string | null {
	if (!sources || sources.length === 0) return null;
	const blocks: string[] = [];
	for (const src of sources) {
		const manifest = getManifest?.(src.docId) ?? null;
		const pageCount = manifest?.pageCount ?? src.pageCount;
		const title = manifest?.title ?? src.title;
		const lines: string[] = [
			`- "${title}" | path: ${src.path} | pages: ${pageCount} | docId: ${src.docId.slice(0, 12)}`,
		];
		if (manifest) {
			const visionPages = manifest.pages.filter((p) => p.hasVisionNotes).map((p) => p.page);
			const flaggedPages = manifest.pages
				.filter((p) => p.mathDensity >= 0.03 || p.imageCount > 0 || p.kind === "image-only")
				.map((p) => p.page);
			if (flaggedPages.length > 0) {
				const shown = flaggedPages.slice(0, 25).join(", ");
				lines.push(`  Math/diagram-heavy pages: ${shown}${flaggedPages.length > 25 ? ", …" : ""}`);
			}
			if (visionPages.length > 0) {
				lines.push(`  Vision-transcribed pages stored: ${visionPages.join(", ")}`);
			}
			if (manifest.outline.length > 0) {
				const outlinePreview = manifest.outline
					.slice(0, 40)
					.map((o) => `  ${"  ".repeat(o.level - 1)}p.${o.page}: ${o.title}`);
				lines.push("  Outline:");
				lines.push(...outlinePreview);
				if (manifest.outline.length > 40) {
					lines.push(`  … (${manifest.outline.length - 40} more headings — call pdf_outline for the full list)`);
				}
			}
		}
		blocks.push(lines.join("\n"));
	}
	return blocks.join("\n\n");
}
