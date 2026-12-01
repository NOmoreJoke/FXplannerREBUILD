"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "@/lib/api/client";
import {
	proposalsApi,
	type ProposalPreviewEditResult,
} from "@/lib/api/proposals";

export interface UseDebouncedProposalPreviewOptions {
	proposalId: string;
	enabled: boolean;
	/** 初始参数基线（与当前草案比对是否产生微调） */
	baselinePayload: Record<string, unknown>;
	/** 当前编辑参数载荷；为 null 或与基线一致时不发请求 */
	draftPayload: Record<string, unknown> | null;
	debounceMs?: number;
}

export interface UseDebouncedProposalPreviewResult {
	previewResult: ProposalPreviewEditResult | null;
	isPreviewing: boolean;
	previewError: string | null;
	resetPreview: () => void;
}

/**
 * 原位微调防抖试算 hook（250ms 防抖 + AbortController 取消竞态）。
 *
 * 工程护栏规定：所有 `useEffect` 与 `setTimeout` 时序控制禁止写在 page/component 中，
 * 统一收口至 `clients/chat-web/hooks/`。仅调用后端只读 `/preview`，不消耗 LLM。
 */
export function useDebouncedProposalPreview({
	proposalId,
	enabled,
	baselinePayload,
	draftPayload,
	debounceMs = 250,
}: UseDebouncedProposalPreviewOptions): UseDebouncedProposalPreviewResult {
	const [previewResult, setPreviewResult] =
		useState<ProposalPreviewEditResult | null>(null);
	const [isPreviewing, setIsPreviewing] = useState(false);
	const [previewError, setPreviewError] = useState<string | null>(null);
	const requestSeqRef = useRef(0);

	const baselineKey = useMemo(
		() => JSON.stringify(baselinePayload),
		[baselinePayload],
	);
	const draftKey = useMemo(
		() => (draftPayload ? JSON.stringify(draftPayload) : null),
		[draftPayload],
	);

	const resetPreview = useCallback(() => {
		requestSeqRef.current += 1;
		setPreviewResult(null);
		setPreviewError(null);
		setIsPreviewing(false);
	}, []);

	useEffect(() => {
		if (!enabled || !draftPayload || draftKey === null || draftKey === baselineKey) {
			setIsPreviewing(false);
			setPreviewError(null);
			if (draftKey === baselineKey) {
				setPreviewResult(null);
			}
			return;
		}

		const seq = ++requestSeqRef.current;
		const controller = new AbortController();
		setIsPreviewing(true);
		setPreviewError(null);

		const timer = setTimeout(() => {
			void proposalsApi
				.previewEdit(proposalId, draftPayload, controller.signal)
				.then((result) => {
					if (controller.signal.aborted || requestSeqRef.current !== seq) {
						return;
					}
					setPreviewResult(result);
					setIsPreviewing(false);
				})
				.catch((error: unknown) => {
					if (controller.signal.aborted || requestSeqRef.current !== seq) {
						return;
					}
					if (error instanceof Error && error.name === "AbortError") {
						return;
					}
					setIsPreviewing(false);
					setPreviewError(
						error instanceof ApiError && error.message
							? error.message
							: "参数微调试算失败，请检查输入范围（你的账本没有任何变化）",
					);
				});
		}, debounceMs);

		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [proposalId, enabled, draftKey, baselineKey, draftPayload, debounceMs]);

	return {
		previewResult,
		isPreviewing,
		previewError,
		resetPreview,
	};
}
