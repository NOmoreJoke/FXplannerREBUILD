import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ApiError } from "@/lib/api/client";
import type { ProposalView } from "@/lib/api/proposals";
import { ProposalStage } from "./proposal-stage";

const {
	useOrganizationCapabilitiesMock,
	confirmMutateAsyncMock,
	dismissMutateAsyncMock,
	batchDismissMutateAsyncMock,
	recomputeMutateAsyncMock,
	previewEditMock,
} = vi.hoisted(() => ({
	useOrganizationCapabilitiesMock: vi.fn(),
	confirmMutateAsyncMock: vi.fn(),
	dismissMutateAsyncMock: vi.fn(),
	batchDismissMutateAsyncMock: vi.fn(),
	recomputeMutateAsyncMock: vi.fn(),
	previewEditMock: vi.fn(),
}));

vi.mock("@/lib/api/proposals", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/api/proposals")>();
	return {
		...actual,
		proposalsApi: {
			...actual.proposalsApi,
			previewEdit: previewEditMock,
		},
	};
});

vi.mock("@/lib/hooks/use-organization-capabilities", () => ({
	useOrganizationCapabilities: useOrganizationCapabilitiesMock,
}));

vi.mock("@/lib/hooks/use-proposals", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/hooks/use-proposals")>();
	return {
		...actual,
		useConfirmProposal: () => ({
			mutateAsync: confirmMutateAsyncMock,
			isPending: false,
		}),
		useDismissProposal: () => ({
			mutateAsync: dismissMutateAsyncMock,
			isPending: false,
		}),
		useBatchDismissProposals: () => ({
			mutateAsync: batchDismissMutateAsyncMock,
			isPending: false,
		}),
		useRecomputeProposal: () => ({
			mutateAsync: recomputeMutateAsyncMock,
			isPending: false,
		}),
	};
});

function buildProposal(overrides: Partial<ProposalView> = {}): ProposalView {
	return {
		id: "prop-1",
		organizationId: "org-1",
		kind: "PLAN_CREATE",
		status: "PENDING",
		inputPayload: {
			name: "海外采购备款",
			targetCurrency: "USD",
			targetAmount: "10000",
			allocatedAmount: "2000",
			expectUseDate: "2027-08-01T00:00:00.000Z",
			prepLeadDays: 3,
			pacePreference: "balanced",
		} as unknown as Record<string, never>,
		previewSnapshot: {
			kind: "PLAN_CREATE",
			name: "海外采购备款",
			targetCurrency: "USD",
			targetAmount: "10000.0000",
			allocatedAmount: "2000.0000",
			expectUseDate: "2027-08-01T00:00:00.000Z",
			latestPrepDate: "2027-07-28T00:00:00.000Z",
			installments: [
				{ seq: 1, scheduledAt: "2027-05-01T00:00:00.000Z", amount: "4000.0000" },
				{ seq: 2, scheduledAt: "2027-06-01T00:00:00.000Z", amount: "4000.0000" },
			],
			caps: { allocatableBalance: "5000.0000", maxAllocatable: "5000.0000" },
		} as unknown as Record<string, never>,
		baseRevisions: { USD: "1" },
		expiresAt: "2026-12-03T00:00:00.000Z",
		createdAt: "2026-12-02T00:00:00.000Z",
		...overrides,
	};
}

describe("ProposalStage（B1 队列条件显示与全 11 态验证）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useOrganizationCapabilitiesMock.mockReturnValue({
			can: () => true,
			onboardingCompleted: true,
			isTeamWorkspace: false,
			organizationName: "个人账本",
			baseCurrency: "CNY",
		});
	});

	afterEach(() => {
		cleanup();
	});

	it("empty / thinking / error 全态展示正确文案与重试入口", () => {
		const onRetry = vi.fn();
		const { rerender } = render(
			<ProposalStage
				proposals={[]}
				selectedProposalId={null}
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={null}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);
		expect(screen.getByTestId("proposal-stage-idle").textContent).toContain(
			"账本实况简报",
		);

		rerender(
			<ProposalStage
				proposals={[]}
				selectedProposalId={null}
				onSelectProposal={vi.fn()}
				anyStreaming={true}
				streamSteps={[
					{ step: 1, label: "理解问题并检查权限", state: "done" },
					{ step: 2, label: "核对实时账户与排期", state: "running" },
				]}
				streamProposal={null}
				streamStageSignal={null}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);
		expect(screen.getByTestId("proposal-stage-thinking").textContent).toContain(
			"核对实时账户与排期",
		);

		rerender(
			<ProposalStage
				proposals={[]}
				selectedProposalId={null}
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={null}
				streamError="上游模型暂时拥堵"
				orgToolsEnabled={true}
				activeLimit={20}
				onRetryLastError={onRetry}
			/>,
		);
		expect(screen.getByTestId("proposal-stage-error").textContent).toContain(
			"还没有生成预演单，你的账本没有任何变化",
		);
		fireEvent.click(screen.getByTestId("proposal-stage-error-retry"));
		expect(onRetry).toHaveBeenCalledTimes(1);
	});

	it("仅 1 条活跃预演单时隐藏 B1 队列条；>= 2 条时显示且队列点击可清除阻断信号", () => {
		const single = [buildProposal({ id: "p1" })];
		const onSelect = vi.fn();
		const onClearSignal = vi.fn();
		const { rerender } = render(
			<ProposalStage
				proposals={single}
				selectedProposalId="p1"
				onSelectProposal={onSelect}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={null}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);
		expect(screen.queryByTestId("proposal-queue-bar")).toBeNull();

		const two = [
			buildProposal({ id: "p1" }),
			buildProposal({ id: "p2", status: "STALE" }),
		];
		rerender(
			<ProposalStage
				proposals={two}
				selectedProposalId="p1"
				onSelectProposal={onSelect}
				onClearStageSignal={onClearSignal}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={{
					state: "noperm",
					code: "PERMISSION_DENIED",
					message: "无权起草新计划",
				}}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);
		expect(screen.getByTestId("proposal-queue-bar")).toBeTruthy();
		fireEvent.click(screen.getByTestId("proposal-queue-item-p2"));
		expect(onClearSignal).toHaveBeenCalledTimes(1);
		expect(onSelect).toHaveBeenCalledWith("p2");
	});

	it("409 STALE 差异表在 status 重拉切换后持久保留，且必须勾选才可确认", async () => {
		confirmMutateAsyncMock.mockRejectedValueOnce(
			new ApiError("账本数字已更新", 409, "PROPOSAL_STALE", {
				code: "PROPOSAL_STALE",
				message: "账本数字已更新",
				data: {
					reason: "LEDGER_DRIFT",
					diff: [
						{
							field: "allocatedAmount",
							label: "已分配外币",
							before: "2000",
							after: "1000",
						},
					],
					refreshedPreview: buildProposal().previewSnapshot,
					baseRevisions: { USD: "2" },
				},
			}),
		);

		const { rerender } = render(
			<ProposalStage
				proposals={[buildProposal({ id: "p1", status: "PENDING" })]}
				selectedProposalId="p1"
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={null}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);

		fireEvent.click(screen.getByTestId("proposal-confirm-button"));
		await vi.waitFor(() => {
			expect(screen.getByTestId("proposal-diff-panel").textContent).toContain(
				"已分配外币",
			);
		});

		// 模拟 refetch 返回 STALE 状态后 diff 对照表依然保留不丢失
		rerender(
			<ProposalStage
				proposals={[buildProposal({ id: "p1", status: "STALE" })]}
				selectedProposalId="p1"
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={null}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);

		expect(screen.getByTestId("proposal-diff-panel").textContent).toContain(
			"已分配外币",
		);
		const confirmBtn = screen.getByTestId(
			"proposal-confirm-button",
		) as HTMLButtonElement;
		expect(confirmBtn.disabled).toBe(true);
		fireEvent.click(screen.getByTestId("proposal-stale-ack-checkbox"));
		expect(confirmBtn.disabled).toBe(false);
	});

	it("PLAN_ADJUST 存在未保存微调时触发 409 STALE 会自动重跑预览，勾选核对后恢复可提交", async () => {
		const adjustProposal = buildProposal({
			id: "p-adj-1",
			kind: "PLAN_ADJUST",
			status: "PENDING",
			inputPayload: {
				planId: "plan-1",
				newTargetAmount: "1500.0000",
			} as unknown as Record<string, never>,
			previewSnapshot: {
				kind: "PLAN_ADJUST",
				planId: "plan-1",
				planName: "学费计划",
				targetCurrency: "USD",
				expectUseDate: "2027-02-01T00:00:00.000Z",
				planStatus: "ACTIVE",
				adjustPreview: {
					reopen: false,
					before: {
						targetAmount: "1500.0000",
						allocAmount: "500.0000",
						usedAmount: "0.0000",
						pacePreference: "balanced",
						prepLeadDays: 3,
					},
					after: {
						targetAmount: "1500.0000",
						allocAmount: "500.0000",
						usedAmount: "0.0000",
						pacePreference: "balanced",
						prepLeadDays: 3,
					},
					impact: {
						releasedAmount: "0.0000",
						newGap: "1000.0000",
						newSchedule: [],
					},
					caps: {
						limit: "2000.0000",
						unallocatedBalance: "1000.0000",
					},
					newLatestPrepDate: "2027-01-29T00:00:00.000Z",
				},
			} as unknown as Record<string, never>,
		});

		previewEditMock.mockResolvedValue({
			proposalId: "p-adj-1",
			kind: "PLAN_ADJUST",
			inputPayload: { planId: "plan-1", newTargetAmount: "1800" },
			previewSnapshot: adjustProposal.previewSnapshot,
			baseRevisions: { USD: "2" },
			fieldDiff: {},
			previewDiff: [],
		});
		confirmMutateAsyncMock.mockRejectedValueOnce(
			new ApiError("账本刚刚更新", 409, "PROPOSAL_STALE", {
				code: "PROPOSAL_STALE",
				message: "账本刚刚更新",
				data: {
					reason: "LEDGER_DRIFT",
					diff: [
						{
							field: "impact.newGap",
							label: "调整后资金缺口",
							before: "1300.0000",
							after: "1200.0000",
						},
					],
					refreshedPreview: adjustProposal.previewSnapshot,
					baseRevisions: { USD: "2" },
				},
			}),
		);

		render(
			<ProposalStage
				proposals={[adjustProposal]}
				selectedProposalId="p-adj-1"
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={null}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);

		// 修改目标金额触发第一轮防抖预览
		fireEvent.change(screen.getByTestId("proposal-input-target-amount"), {
			target: { value: "1800" },
		});
		await vi.waitFor(
			() => {
				expect(previewEditMock).toHaveBeenCalledTimes(1);
			},
			{ timeout: 1500 },
		);

		// 点确认收到 409 STALE → resetPreview + triggerRefresh 自动发出第 2 次 preview
		fireEvent.click(screen.getByTestId("proposal-confirm-button"));
		await vi.waitFor(
			() => {
				expect(previewEditMock).toHaveBeenCalledTimes(2);
			},
			{ timeout: 1500 },
		);

		const confirmBtn = screen.getByTestId(
			"proposal-confirm-button",
		) as HTMLButtonElement;
		expect(confirmBtn.disabled).toBe(true);
		fireEvent.click(screen.getByTestId("proposal-stale-ack-checkbox"));
		expect(confirmBtn.disabled).toBe(false);
	});

	it("输入非法缓冲天数时阻塞提交（不静默降级为 3）", () => {
		render(
			<ProposalStage
				proposals={[buildProposal({ id: "p1" })]}
				selectedProposalId="p1"
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={null}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);

		fireEvent.change(screen.getByTestId("proposal-input-prep-days"), {
			target: { value: "99" },
		});
		expect(screen.getByTestId("proposal-validation-error").textContent).toContain(
			"1–30",
		);
		expect(
			(screen.getByTestId("proposal-confirm-button") as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("CONFIRMED / DISMISSED / SUPERSEDED / EXPIRED / INVALIDATED / LEGACY 全终态展示正确且无死胡同", () => {
		const onSelect = vi.fn();
		const activeTwo = buildProposal({ id: "p-active-2" });

		const { rerender } = render(
			<ProposalStage
				proposals={[
					buildProposal({
						id: "p-ok",
						status: "CONFIRMED",
						committedTargetId: "plan-99",
					}),
					activeTwo,
				]}
				selectedProposalId="p-ok"
				onSelectProposal={onSelect}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={null}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);
		expect(
			screen.getByTestId("proposal-confirmed-plan-link").getAttribute("href"),
		).toBe("/plans/plan-99");
		fireEvent.click(screen.getByTestId("proposal-next-active-button"));
		expect(onSelect).toHaveBeenCalledWith("p-active-2");

		for (const status of [
			"DISMISSED",
			"SUPERSEDED",
			"EXPIRED",
			"INVALIDATED",
			"LEGACY",
		] as const) {
			rerender(
				<ProposalStage
					proposals={[buildProposal({ id: `p-${status}`, status })]}
					selectedProposalId={`p-${status}`}
					onSelectProposal={onSelect}
					anyStreaming={false}
					streamSteps={[]}
					streamProposal={null}
					streamStageSignal={null}
					streamError={null}
					orgToolsEnabled={true}
					activeLimit={20}
				/>,
			);
			expect(
				screen.getByTestId(`proposal-card-${status.toLowerCase()}`).textContent,
			).toContain("账本无变化");
		}
	});

	it("触发 20 条上限信号与 noperm（含 safeRedirect）且批量收起失败有提示", async () => {
		batchDismissMutateAsyncMock.mockRejectedValueOnce(new Error("网络异常"));
		const items = [buildProposal({ id: "p1" }), buildProposal({ id: "p2" })];
		const { rerender } = render(
			<ProposalStage
				proposals={items}
				selectedProposalId="p1"
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={{
					state: "limit",
					code: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
					message: "活跃预演单已达上限 2 条，请先清理",
				}}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={2}
			/>,
		);

		fireEvent.click(screen.getByTestId("limit-dismiss-checkbox-p1"));
		fireEvent.click(screen.getByTestId("limit-batch-dismiss-button"));
		await vi.waitFor(() => {
			expect(screen.getByTestId("limit-batch-error").textContent).toContain(
				"批量收起失败",
			);
		});

		rerender(
			<ProposalStage
				proposals={[]}
				selectedProposalId={null}
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={{
					state: "noperm",
					code: "PERMISSION_DENIED",
					message: "当前角色无权起草预演单",
					meta: { safeRedirect: "/plans" },
				}}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);
		expect(
			screen.getByTestId("proposal-signal-redirect").getAttribute("href"),
		).toBe("/plans");
	});

	it("上限退出阈值优先读取 streamStageSignal.meta.limit，且金额按币种精度格式化（JPY 整数 / USD 两位小数）", () => {
		const { rerender } = render(
			<ProposalStage
				proposals={[
					buildProposal({
						id: "p-jpy",
						inputPayload: {
							name: "东京旅费",
							targetCurrency: "JPY",
							targetAmount: "150000",
							allocatedAmount: "10000",
							expectUseDate: "2027-08-01T00:00:00.000Z",
							prepLeadDays: 3,
							pacePreference: "balanced",
						} as unknown as Record<string, never>,
						previewSnapshot: {
							kind: "PLAN_CREATE",
							name: "东京旅费",
							targetCurrency: "JPY",
							targetAmount: "150000.0000",
							allocatedAmount: "10000.0000",
							expectUseDate: "2027-08-01T00:00:00.000Z",
							latestPrepDate: "2027-07-28T00:00:00.000Z",
							installments: [
								{
									seq: 1,
									scheduledAt: "2027-05-01T00:00:00.000Z",
									amount: "140000.0000",
								},
							],
							caps: {
								allocatableBalance: "20000.0000",
								maxAllocatable: "20000.0000",
							},
						} as unknown as Record<string, never>,
					}),
				]}
				selectedProposalId="p-jpy"
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={null}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);

		const jpyCard = screen.getByTestId("proposal-card-active").textContent ?? "";
		expect(jpyCard).toContain("150000 JPY");
		expect(jpyCard).not.toContain("150000.0000");

		// 活跃数为 2，meta.limit 为 2 时应进入 limit 态；随后活跃数降至 1（< meta.limit=2）应自动退出
		rerender(
			<ProposalStage
				proposals={[
					buildProposal({ id: "p1" }),
					buildProposal({ id: "p2" }),
				]}
				selectedProposalId="p1"
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={{
					state: "limit",
					code: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
					message: "已达上限",
					meta: { limit: 2 },
				}}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);
		expect(screen.getByTestId("proposal-stage-limit").textContent).toContain(
			"已达 2 条上限",
		);

		rerender(
			<ProposalStage
				proposals={[buildProposal({ id: "p1" })]}
				selectedProposalId="p1"
				onSelectProposal={vi.fn()}
				anyStreaming={false}
				streamSteps={[]}
				streamProposal={null}
				streamStageSignal={{
					state: "limit",
					code: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
					message: "已达上限",
					meta: { limit: 2 },
				}}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);
		expect(screen.queryByTestId("proposal-stage-limit")).toBeNull();
		const usdCard = screen.getByTestId("proposal-card-active").textContent ?? "";
		expect(usdCard).toContain("10000.00 USD");
		expect(usdCard).not.toContain("10000.0000");
	});
});
