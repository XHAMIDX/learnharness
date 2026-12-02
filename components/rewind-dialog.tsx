"use client";

import type { ReactElement, ReactNode } from "react";
import { HostDialog } from "@/components/host-dialog";
import { useBackdropDismiss } from "@/components/backdrop-dismiss";

export type RewindMode = "revert" | "edit";

function dialogCopy(mode: RewindMode, hasLater: boolean, hasImages: boolean): { title: string; line: string; action: string } {
	if (mode === "revert") {
		const base = hasLater
			? "This message and everything after it will be removed, and its text moved back into the composer. Existing knowledge graph nodes are kept."
			: "This message will be removed and its text moved back into the composer.";
		return {
			title: "Revert to before this message?",
			line: hasImages ? `${base} Attached images on this message cannot be restored into the composer.` : base,
			action: "Revert",
		};
	}
	return {
		title: "Edit message and regenerate?",
		line: "Everything after this message will be removed before sending your updated message. Existing knowledge graph nodes are kept.",
		action: "Save & Resend",
	};
}

/** Pure dialog body — exported for SSR tests alongside the AbortTurnBody pattern. */
export function RewindDialogBody({
	mode,
	hasLater,
	hasImages = false,
	busy = false,
	error,
	onClose,
	onConfirm,
	renderFrame,
}: {
	mode: RewindMode;
	hasLater: boolean;
	hasImages?: boolean;
	busy?: boolean;
	error?: string | null;
	onClose: () => void;
	onConfirm: () => void;
	renderFrame?: (frame: ReactElement<{ children: ReactNode }>) => ReactNode;
}) {
	const backdropDismiss = useBackdropDismiss(() => {
		if (!busy) onClose();
	});
	const copy = dialogCopy(mode, hasLater, hasImages);
	const frame = (
		<div
			className="mx-4 w-full max-w-sm rounded-xl border bg-card p-5 shadow-lg"
			onClick={(e) => e.stopPropagation()}
		>
			<h2 className="text-sm font-semibold text-card-foreground" data-testid="rewind-dialog-title">
				{copy.title}
			</h2>
			<p className="mt-1.5 text-xs text-muted-foreground" data-testid="rewind-dialog-line">
				{copy.line}
			</p>
			{error && (
				<p className="mt-2 text-xs text-destructive" data-testid="rewind-dialog-error">
					{error}
				</p>
			)}
			<div className="mt-4 flex justify-end gap-2">
				<button
					type="button"
					data-testid="rewind-dialog-cancel"
					disabled={busy}
					onClick={onClose}
					className="rounded-sm px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
				>
					Cancel
				</button>
				<button
					type="button"
					data-testid="rewind-dialog-confirm"
					disabled={busy}
					onClick={onConfirm}
					className="rounded-sm border border-destructive/50 bg-destructive/10 px-3 py-1.5 text-xs text-destructive transition-colors hover:bg-destructive/20 disabled:opacity-50"
				>
					{busy ? "Working…" : copy.action}
				</button>
			</div>
		</div>
	);
	if (renderFrame) return renderFrame(frame);
	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label={copy.title}
			data-testid="rewind-dialog"
			className="fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm"
			{...backdropDismiss}
		>
			{frame}
		</div>
	);
}

export function RewindDialog({
	state,
	busy = false,
	error,
	onClose,
	onConfirm,
}: {
	state: { mode: RewindMode; hasLater: boolean; hasImages?: boolean } | null;
	busy?: boolean;
	error?: string | null;
	onClose: () => void;
	onConfirm: () => void;
}) {
	if (!state) return null;
	const copy = dialogCopy(state.mode, state.hasLater, state.hasImages ?? false);
	return (
		<RewindDialogBody
			mode={state.mode}
			hasLater={state.hasLater}
			hasImages={state.hasImages}
			busy={busy}
			error={error}
			onClose={onClose}
			onConfirm={onConfirm}
			renderFrame={(frame) => (
				<HostDialog
					open
					frame={frame}
					aria-label={copy.title}
					onClose={() => {
						if (busy) return;
						onClose();
						return "closed";
					}}
					backdropProps={{
						className: "fixed inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm",
						"data-testid": "rewind-dialog",
					}}
				>
					{frame.props.children}
				</HostDialog>
			)}
		/>
	);
}
