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

	it("参数未偏离基线时不触发试算；连续修改仅触发 250ms 末次请求", async () => {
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
		expect(result.current.previewDraftKey).toBe(
			JSON.stringify({ targetAmount: "15000" }),
		);
		expect(result.current.previewResult?.previewSnapshot).toEqual({
			targetAmount: "15000.0000",
		});
	});

	it("在途请求期间继续修改：立即中止前次 AbortSignal、清空旧试算并丢弃乱序晚到响应", async () => {
		let resolveFirst!: (val: unknown) => void;
		let resolveSecond!: (val: unknown) => void;
		let firstSignal: AbortSignal | undefined;

		previewEditMock
			.mockImplementationOnce(
				(_id: string, _payload: unknown, signal: AbortSignal) => {
					firstSignal = signal;
					return new Promise((resolve) => {
						resolveFirst = resolve;
					});
				},
			)
			.mockImplementationOnce(() => {
				return new Promise((resolve) => {
					resolveSecond = resolve;
				});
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

		rerender({ draft: { targetAmount: "11000" } });
		await act(async () => {
			vi.advanceTimersByTime(250);
			await Promise.resolve();
		});
		expect(firstSignal?.aborted).toBe(false);

		// 修改为 12000：前一个在途 AbortSignal 必须立即 aborted 且试算清空
		rerender({ draft: { targetAmount: "12000" } });
		expect(firstSignal?.aborted).toBe(true);
		expect(result.current.previewResult).toBeNull();
		expect(result.current.previewDraftKey).toBeNull();

		await act(async () => {
			vi.advanceTimersByTime(250);
			await Promise.resolve();
		});

		// 先完成第 2 次、再迟到兑现第 1 次：第 1 次绝不能覆盖第 2 次
		await act(async () => {
			resolveSecond({
				proposalId: "prop-1",
				kind: "PLAN_CREATE",
				inputPayload: {},
				previewSnapshot: { targetAmount: "12000.0000" },
				baseRevisions: { USD: "1" },
				fieldDiff: {},
				previewDiff: [],
			});
			await Promise.resolve();
		});
		await act(async () => {
			resolveFirst({
				proposalId: "prop-1",
				kind: "PLAN_CREATE",
				inputPayload: {},
				previewSnapshot: { targetAmount: "11000.0000" },
				baseRevisions: { USD: "1" },
				fieldDiff: {},
				previewDiff: [],
			});
			await Promise.resolve();
		});

		expect(result.current.previewResult?.previewSnapshot).toEqual({
			targetAmount: "12000.0000",
		});
	});
});
