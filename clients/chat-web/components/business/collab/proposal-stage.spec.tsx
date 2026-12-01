import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ProposalView } from "@/lib/api/proposals";
import { ProposalStage } from "./proposal-stage";

const {
	useOrganizationCapabilitiesMock,
	confirmMutateAsyncMock,
	dismissMutateAsyncMock,
	batchDismissMutateAsyncMock,
	recomputeMutateAsyncMock,
} = vi.hoisted(() => ({
	useOrganizationCapabilitiesMock: vi.fn(),
	confirmMutateAsyncMock: vi.fn(),
	dismissMutateAsyncMock: vi.fn(),
	batchDismissMutateAsyncMock: vi.fn(),
	recomputeMutateAsyncMock: vi.fn(),
}));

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

describe("ProposalStage（B1 队列条件显示与全态验证）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useOrganizationCapabilitiesMock.mockReturnValue({
			can: () => true,
			onboardingCompleted: true,
			isTeamWorkspace: false,
			organizationName: "个人账本",
		});
	});

	afterEach(() => {
		cleanup();
	});

	it("仅 1 条活跃预演单时隐藏 B1 队列条；>= 2 条时显示并可切换", () => {
		const single = [buildProposal({ id: "p1" })];
		const { rerender } = render(
			<ProposalStage
				proposals={single}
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
		expect(screen.queryByTestId("proposal-queue-bar")).toBeNull();
		expect(screen.getByTestId("proposal-card-active")).toBeTruthy();

		const two = [
			buildProposal({ id: "p1" }),
			buildProposal({ id: "p2", status: "STALE" }),
		];
		const onSelect = vi.fn();
		rerender(
			<ProposalStage
				proposals={two}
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
		expect(screen.getByTestId("proposal-queue-bar")).toBeTruthy();
		fireEvent.click(screen.getByTestId("proposal-queue-item-p2"));
		expect(onSelect).toHaveBeenCalledWith("p2");
	});

	it("STALE 状态必须勾选「我已核对最新数字」才能解锁确认记账按钮", () => {
		render(
			<ProposalStage
				proposals={[buildProposal({ id: "p-stale", status: "STALE" })]}
				selectedProposalId="p-stale"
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

		const confirmBtn = screen.getByTestId(
			"proposal-confirm-button",
		) as HTMLButtonElement;
		expect(confirmBtn.disabled).toBe(true);

		fireEvent.click(screen.getByTestId("proposal-stale-ack-checkbox"));
		expect(confirmBtn.disabled).toBe(false);
	});

	it("CONFIRMED 终态切换为已入账回执卡；失败态明确写出「还没有生成预演单，你的账本没有任何变化」", () => {
		const { rerender } = render(
			<ProposalStage
				proposals={[
					buildProposal({
						id: "p-ok",
						status: "CONFIRMED",
						committedTargetId: "plan-99",
					}),
				]}
				selectedProposalId="p-ok"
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
		expect(
			screen.getByTestId("proposal-confirmed-plan-link").getAttribute("href"),
		).toBe("/plans/plan-99");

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
			/>,
		);
		expect(screen.getByTestId("proposal-stage-error").textContent).toContain(
			"还没有生成预演单，你的账本没有任何变化",
		);
	});

	it("触发 20 条上限信号时支持勾选批量收起", () => {
		const items = [buildProposal({ id: "p1" }), buildProposal({ id: "p2" })];
		render(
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
					message: "活跃预演单已达上限 20 条，请先清理",
				}}
				streamError={null}
				orgToolsEnabled={true}
				activeLimit={20}
			/>,
		);

		fireEvent.click(screen.getByTestId("limit-dismiss-checkbox-p1"));
		fireEvent.click(screen.getByTestId("limit-batch-dismiss-button"));
		expect(batchDismissMutateAsyncMock).toHaveBeenCalledWith(["p1"]);
	});

	it("多人团队态无写权限时显示组织分工只读提示", () => {
		useOrganizationCapabilitiesMock.mockReturnValue({
			can: () => false,
			onboardingCompleted: true,
			isTeamWorkspace: true,
			organizationName: "知爻财务组",
		});

		render(
			<ProposalStage
				proposals={[buildProposal({ id: "p-ro" })]}
				selectedProposalId="p-ro"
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

		expect(screen.getByTestId("proposal-card-active").textContent).toContain(
			"知爻财务组",
		);
		expect(screen.getByTestId("proposal-readonly-hint")).toBeTruthy();
		expect(screen.queryByTestId("proposal-confirm-button")).toBeNull();
	});
});
