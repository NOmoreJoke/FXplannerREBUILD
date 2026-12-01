import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDebouncedProposalPreview } from "./use-debounced-proposal-preview";

const previewEditMock = vi.fn();

vi.mock("@/lib/api/proposals", () => ({
	proposalsApi: {
		previewEdit: (...args: unknown[]) => previewEditMock(...args),
	},
}));

describe("useDebouncedProposalPreview", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("参数未偏离基线时不触发试算；连续修改仅触发 250ms 末次请求并中止前次信号", async () => {
		previewEditMock.mockResolvedValue({
			proposalId: "prop-1",
			kind: "PLAN_CREATE",
			inputPayload: {},
			previewSnapshot: { targetAmount: "15000.0000" },
			baseRevisions: { USD: "1" },
			fieldDiff: {},
			previewDiff: [],
		});

		const baseline = { targetAmount: "10000" };
		const { result, rerender } = renderHook(
			({ draft }: { draft: Record<string, unknown> }) =>
				useDebouncedProposalPreview({
					proposalId: "prop-1",
					enabled: true,
					baselinePayload: baseline,
					draftPayload: draft,
					debounceMs: 250,
				}),
			{ initialProps: { draft: baseline } },
		);

		expect(previewEditMock).not.toHaveBeenCalled();

		rerender({ draft: { targetAmount: "12000" } });
		act(() => {
			vi.advanceTimersByTime(150);
		});
		expect(previewEditMock).not.toHaveBeenCalled();

		rerender({ draft: { targetAmount: "15000" } });
		act(() => {
			vi.advanceTimersByTime(249);
		});
		expect(previewEditMock).not.toHaveBeenCalled();

		await act(async () => {
			vi.advanceTimersByTime(1);
			await Promise.resolve();
		});

		expect(previewEditMock).toHaveBeenCalledTimes(1);
		expect(previewEditMock).toHaveBeenCalledWith(
			"prop-1",
			{ targetAmount: "15000" },
			expect.any(AbortSignal),
		);
		expect(result.current.isPreviewing).toBe(false);
		expect(result.current.previewResult?.previewSnapshot).toEqual({
			targetAmount: "15000.0000",
		});
	});
});
