/**
 * PdfStore — filesystem adapter for persistent extracted PDF pages and
 * on-demand Vision transcriptions under PATHS.pdfStore (data/pdf-store/).
 *
 * Layout per content-addressed document (docId = 64-hex SHA-256 of PDF bytes):
 *   data/pdf-store/<docId>/manifest.json
 *   data/pdf-store/<docId>/pages/<page>.md
 *
 * Idioms match src/store/chats.ts and src/store/jobs.ts: sync fs, strict id
 * guards, atomic file writes, and turbopackIgnore on mutable runtime paths.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS } from "../../config.ts";
import {
	isPdfDocId,
	parseStoredPdfPage,
	serializeStoredPdfPage,
	type PdfDocumentManifest,
	type PdfStoredPage,
	type PdfStoredPageMeta,
} from "../core/contracts.ts";
import type { PdfStore, SavePdfDocumentInput } from "../core/ports.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

function docDir(docId: string): string {
	if (!isPdfDocId(docId)) throw new Error(`Invalid PDF docId: ${docId}`);
	return path.join(/* turbopackIgnore: true */ PATHS.pdfStore, docId);
}

function manifestFile(docId: string): string {
	return path.join(/* turbopackIgnore: true */ docDir(docId), "manifest.json");
}

function pagesDir(docId: string): string {
	return path.join(/* turbopackIgnore: true */ docDir(docId), "pages");
}

function pageFile(docId: string, page: number): string {
	if (!Number.isInteger(page) || page < 1) throw new Error(`Invalid PDF page number: ${page}`);
	return path.join(/* turbopackIgnore: true */ pagesDir(docId), `${page}.md`);
}

function getManifest(docId: string): PdfDocumentManifest | null {
	if (!isPdfDocId(docId)) return null;
	try {
		const raw = fs.readFileSync(/* turbopackIgnore: true */ manifestFile(docId), "utf-8");
		const parsed = JSON.parse(raw) as PdfDocumentManifest;
		if (!parsed || typeof parsed !== "object" || parsed.docId !== docId || !Array.isArray(parsed.pages)) {
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

function listManifests(): PdfDocumentManifest[] {
	try {
		if (!fs.existsSync(/* turbopackIgnore: true */ PATHS.pdfStore)) return [];
		return fs
			.readdirSync(/* turbopackIgnore: true */ PATHS.pdfStore)
			.filter((name) => isPdfDocId(name))
			.map((name) => getManifest(name))
			.filter((m): m is PdfDocumentManifest => m !== null)
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
	} catch {
		return [];
	}
}

function findManifestByPath(sourcePath: string): PdfDocumentManifest | null {
	const trimmed = sourcePath.trim();
	if (!trimmed) return null;
	for (const manifest of listManifests()) {
		if (manifest.paths.includes(trimmed)) return manifest;
	}
	return null;
}

function getPage(docId: string, page: number): PdfStoredPage | null {
	if (!isPdfDocId(docId) || !Number.isInteger(page) || page < 1) return null;
	try {
		const raw = fs.readFileSync(/* turbopackIgnore: true */ pageFile(docId, page), "utf-8");
		return parseStoredPdfPage(page, raw);
	} catch {
		return null;
	}
}

function getPages(docId: string, pages: readonly number[]): PdfStoredPage[] {
	const unique = [...new Set(pages.filter((p) => Number.isInteger(p) && p >= 1))].sort((a, b) => a - b);
	const out: PdfStoredPage[] = [];
	for (const p of unique) {
		const stored = getPage(docId, p);
		if (stored) out.push(stored);
	}
	return out;
}

function saveDocument(input: SavePdfDocumentInput): PdfDocumentManifest {
	if (!isPdfDocId(input.docId)) throw new Error(`Invalid PDF docId: ${input.docId}`);
	const existing = getManifest(input.docId);
	const now = new Date().toISOString();
	const pDir = pagesDir(input.docId);
	fs.mkdirSync(pDir, { recursive: true });

	const pageMetas: PdfStoredPageMeta[] = [];
	for (const p of input.pages) {
		const priorPage = existing ? getPage(input.docId, p.page) : null;
		const visionNotes = priorPage?.visionNotes;
		writeFileAtomicSync(
			pageFile(input.docId, p.page),
			serializeStoredPdfPage(p.markdown, visionNotes),
			{ allowInPlaceFallback: true },
		);
		pageMetas.push({
			page: p.page,
			kind: p.kind,
			textLength: p.textLength,
			imageCount: p.imageCount,
			mathDensity: p.mathDensity,
			hasVisionNotes: Boolean(visionNotes?.trim()),
		});
	}

	const paths = [...new Set([...(existing?.paths ?? []), input.sourcePath.trim()].filter(Boolean))];
	const manifest: PdfDocumentManifest = {
		docId: input.docId,
		title: existing?.title || input.title,
		paths,
		fileSize: input.fileSize,
		pageCount: input.pages.length,
		meanTextLength: input.meanTextLength,
		outline: input.outline,
		pages: pageMetas,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
	};
	writeFileAtomicSync(manifestFile(input.docId), JSON.stringify(manifest, null, "\t"), {
		allowInPlaceFallback: true,
	});
	return manifest;
}

function saveVisionNotes(docId: string, page: number, visionNotes: string): PdfStoredPage | null {
	const manifest = getManifest(docId);
	if (!manifest || page < 1 || page > manifest.pageCount) return null;
	const existingPage = getPage(docId, page) ?? { page, markdown: "" };
	const trimmed = visionNotes.trim();
	writeFileAtomicSync(
		pageFile(docId, page),
		serializeStoredPdfPage(existingPage.markdown, trimmed || undefined),
		{ allowInPlaceFallback: true },
	);
	const nextPages = manifest.pages.map((meta) =>
		meta.page === page ? { ...meta, hasVisionNotes: Boolean(trimmed) } : meta,
	);
	const nextManifest: PdfDocumentManifest = {
		...manifest,
		pages: nextPages,
		updatedAt: new Date().toISOString(),
	};
	writeFileAtomicSync(manifestFile(docId), JSON.stringify(nextManifest, null, "\t"), {
		allowInPlaceFallback: true,
	});
	return trimmed
		? { page, markdown: existingPage.markdown, visionNotes: trimmed }
		: { page, markdown: existingPage.markdown };
}

export const pdfStore: PdfStore = {
	getManifest,
	findManifestByPath,
	listManifests,
	saveDocument,
	getPage,
	getPages,
	saveVisionNotes,
};
