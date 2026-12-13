import type { ResolvedRigor } from "../../core/contracts.ts";
import type { AgentKind } from "../teacher-agent.ts";

/**
 * Dynamic prompt appendix for:
 *  1. Persistent PDF Store access (`pdf_outline`, `pdf_read_pages`, `pdf_text_search` + attached session PDF outlines)
 *  2. Expert Questioning & Source-Grounded Rigor (`rigor === "expert"`)
 *
 * Kept outside numeric `.md` files in `src/agent/prompts/<role>/` so the
 * static segment list (`effectivePromptSegments`) stays backward-compatible
 * with user prompt overrides while composing dynamically per turn.
 */

export function buildPdfStoreInstructions(opts: {
	pdfToolsEnabled?: boolean;
	pdfSourcesText?: string | null;
}): string | null {
	const parts: string[] = [];
	if (opts.pdfToolsEnabled) {
		parts.push(
			[
				"## Persistent PDF text store — exact reading on demand",
				"",
				"Every processed PDF has its exact per-page Markdown (and any Vision transcriptions of equations/diagrams) stored permanently on disk.",
				"When working with a learner's PDF, use the direct synchronous store tools instead of relying on memory or short summaries:",
				"- `pdf_outline({ path })` — call first to extract/store the PDF once and inspect its total pages, heading-to-page outline, and math/diagram-heavy pages.",
				"- `pdf_text_search({ path, query, literal?, context_lines? })` — locate exact sections, terms, theorems, or symbols across all stored pages.",
				"- `pdf_read_pages({ path, pages })` — read the exact verbatim stored text and Vision transcriptions of specific pages (e.g. `\"4-7\"` or `\"12,15\"`) directly in this turn.",
				"- `pdf({ path, question })` — dispatch the background Vision PDF reader ONLY when pages are image-only, scanned, or contain dense visual diagrams/equations not yet transcribed; its visual transcriptions are saved back into the store for subsequent `pdf_read_pages` calls.",
			].join("\n"),
		);
	}
	if (opts.pdfSourcesText) {
		parts.push(
			[
				"## Session PDF sources & topic-to-page outlines",
				"",
				"These PDFs are attached to this session and stored on disk. Even after context compaction, their exact page contents remain available via `pdf_read_pages` and `pdf_text_search`:",
				"",
				opts.pdfSourcesText,
			].join("\n"),
		);
	}
	return parts.length > 0 ? parts.join("\n\n") : null;
}

export function buildExpertRigorInstructions(
	kind: AgentKind,
	hasPdfTools: boolean,
	rigor: ResolvedRigor | undefined,
): string | null {
	if (rigor !== "expert") return null;

	const readBeforeAsking = hasPdfTools
		? [
				"1. **Read-before-asking & exact citation enforcement.** When a PDF source is in play, NEVER explain a specific topic or author a question/problem from memory, prior general knowledge, or a compressed brief alone. Call `pdf_read_pages` (using `pdf_outline` / `pdf_text_search` to find the pages) to inspect the exact verbatim passages, equations, definitions, and hypotheses FIRST. Cite exact pages `(p. N)` when explaining or resolving answers.",
			].join("\n")
		: [
				"1. **Exact-source grounding.** Ground every explanation and question in exact definitions, equations, and explicit assumptions from the session's material — never vague paraphrases.",
			].join("\n");

	const roleSpecific =
		kind === "prober"
			? "In probing (`probe` / `recall`), skip surface definitions quickly and test deep structural boundaries: exact mechanism comprehension, necessary conditions, and subtle edge cases that separate genuine mastery from familiarity."
			: kind === "practice"
				? "In practice (`problem`), pose demanding, multi-step problems that require combining specific mechanisms, checking boundary assumptions, and deriving results rigorously — never trivial plug-and-chug recall. Commit a complete, airtight `modelSolution` and evaluate every load-bearing step strictly."
				: "In teaching (`predict`, explanations, and `check` via `quiz` / `explain`), teach the exact mechanism and mathematical/logical why without hand-waving, then pose genuinely challenging, mind-stretching questions that demand deep reasoning rather than surface recall.";

	return [
		"## Expert Rigor Mode — Deep, Specific, Mind-Challenging Pedagogy",
		"",
		"This session is running in **Expert Rigor** mode. Hold both your explanations and your questions to an expert standard:",
		"",
		readBeforeAsking,
		"2. **Exact-source precision & mechanism drills.** Probe specific mechanisms, formulas, invariants, constraints, algorithmic steps, and subtle technical distinctions from the exact material — never generic high-level summaries.",
		"3. **Edge cases, boundary conditions & broken-premise scenarios.** Challenge the learner's mental model by testing where a claim, theorem, or design breaks: ask what fails if a specific hypothesis/assumption is weakened or dropped, why each condition is necessary rather than redundant, and what happens at degenerate or extreme boundary regimes.",
		"4. **Cross-section synthesis & novel transfer.** Combine concepts from multiple pages or sections to analyze an unfamiliar scenario where rote memorization fails and structural derivation is required.",
		"5. **Adversarial distractors & derivation-heavy checks.** In multiple-choice questions, construct symmetric, highly plausible distractors where each wrong option is the exact consequence of a specific subtle misconception, sign/scaling error, or omitted assumption (zero obviously wrong options). In free-recall and practice, demand causal or mathematical derivation step-by-step and grade strictly against every load-bearing link.",
		"",
		roleSpecific,
	].join("\n");
}
