import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api/client";
import {
	extractProposalLimitData,
	extractProposalStaleData,
	parsePlanAdjustPayload,
	parsePlanCreatePayload,
	parsePlanPreviewSnapshot,
	proposalsApi,
} from "./proposals";

const apiClientMock = vi.fn();

vi.mock("@/lib/api/client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/api/client")>();
	return {
		...actual,
		apiClient: (...args: unknown[]) => apiClientMock(...args),
	};
});

describe("proposalsApi & 解析器", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		apiClientMock.mockResolvedValue({});
	});

	it("调用正确的组织提案 REST 端点并透传参数", async () => {
		await proposalsApi.summary();
		expect(apiClientMock).toHaveBeenCalledWith(
			"/organizations/current/proposals/summary",
			{ method: "GET" },
		);

		await proposalsApi.list({ status: "PENDING", conversationId: "c-1", limit: 20 });
		expect(apiClientMock).toHaveBeenCalledWith(
			"/organizations/current/proposals?status=PENDING&conversationId=c-1&limit=20",
			{ method: "GET" },
		);

		const abort = new AbortController();
		await proposalsApi.previewEdit("p/1", { targetAmount: "1200" }, abort.signal);
		expect(apiClientMock).toHaveBeenCalledWith(
			"/organizations/current/proposals/p%2F1/preview",
			{
				method: "POST",
				body: JSON.stringify({ inputPayload: { targetAmount: "1200" } }),
				signal: abort.signal,
			},
		);

		await proposalsApi.confirm("p-1", { acknowledgedStale: true });
		expect(apiClientMock).toHaveBeenCalledWith(
			"/organizations/current/proposals/p-1/confirm",
			{
				method: "POST",
				body: JSON.stringify({ acknowledgedStale: true }),
			},
		);

		await proposalsApi.batchDismiss(["p-1", "p-2"]);
		expect(apiClientMock).toHaveBeenCalledWith(
			"/organizations/current/proposals/batch-dismiss",
			{
				method: "POST",
				body: JSON.stringify({ ids: ["p-1", "p-2"] }),
			},
		);

		await proposalsApi.recompute("p-1");
		expect(apiClientMock).toHaveBeenCalledWith(
			"/organizations/current/proposals/p-1/recompute",
			{ method: "POST" },
		);
	});

	it("安全解析 PLAN_CREATE / PLAN_ADJUST 载荷与预览快照", () => {
		expect(
			parsePlanCreatePayload({
				name: "学费",
				targetCurrency: "USD",
				targetAmount: "10000",
				allocatedAmount: "2000",
				expectUseDate: "2027-06-01T00:00:00.000Z",
				prepLeadDays: 5,
				pacePreference: "conservative",
			}),
		).toMatchObject({
			name: "学费",
			targetCurrency: "USD",
			targetAmount: "10000",
			allocatedAmount: "2000",
			prepLeadDays: 5,
			pacePreference: "conservative",
		});

		expect(
			parsePlanAdjustPayload({
				planId: "plan-1",
				newTargetAmount: "15000",
				confirmReopen: true,
			}),
		).toMatchObject({
			planId: "plan-1",
			newTargetAmount: "15000",
			confirmReopen: true,
		});

		const createSnap = parsePlanPreviewSnapshot("PLAN_CREATE", {
			targetCurrency: "JPY",
			targetAmount: "1200000.0000",
			allocatedAmount: "200000.0000",
			expectUseDate: "2027-08-01T00:00:00.000Z",
			latestPrepDate: "2027-07-28T00:00:00.000Z",
			installments: [{ seq: 1, scheduledAt: "2027-06-01", amount: "500000" }],
			caps: { allocatableBalance: "300000", maxAllocatable: "300000" },
		});
		expect(createSnap).toMatchObject({
			kind: "PLAN_CREATE",
			targetCurrency: "JPY",
			maxAllocatable: "300000",
		});
	});

	it("提取 409 PROPOSAL_STALE 与 PROPOSAL_ACTIVE_LIMIT_EXCEEDED 结构化详情", () => {
		const staleErr = new ApiError("漂移", 409, "PROPOSAL_STALE", {
			code: "PROPOSAL_STALE",
			message: "漂移",
			data: {
				reason: "LEDGER_DRIFT",
				diff: [
					{
						field: "allocatedAmount",
						label: "已分配外币",
						before: "1000",
						after: "500",
					},
				],
				refreshedPreview: { targetAmount: "5000" },
				baseRevisions: { USD: "3" },
			},
		});
		expect(extractProposalStaleData(staleErr)).toEqual({
			reason: "LEDGER_DRIFT",
			diff: [
				{
					field: "allocatedAmount",
					label: "已分配外币",
					before: "1000",
					after: "500",
				},
			],
			refreshedPreview: { targetAmount: "5000" },
			baseRevisions: { USD: "3" },
		});

		const limitErr = new ApiError("上限", 409, "PROPOSAL_ACTIVE_LIMIT_EXCEEDED", {
			code: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
			message: "上限",
			data: { limit: 20, activeCount: 20 },
		});
		expect(extractProposalLimitData(limitErr)).toEqual({
			limit: 20,
			activeCount: 20,
		});
		expect(extractProposalLimitData(new Error("other"))).toBeNull();
	});
});
