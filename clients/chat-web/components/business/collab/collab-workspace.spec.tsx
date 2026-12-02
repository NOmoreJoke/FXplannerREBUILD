import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ApiError } from "@/lib/api/client";
import { CollabWorkspace } from "./collab-workspace";

const {
	useConversationsMock,
	useModelsMock,
	useProposalListMock,
	useProposalSummaryMock,
	useSearchParamsMock,
	useChatMock,
	canMock,
	sendMock,
} = vi.hoisted(() => {
	const dom = (
		globalThis as { jsdom?: { window: Window & { localStorage?: Storage } } }
	).jsdom;
	const jsdomStorage = dom?.window?.localStorage;
	if (jsdomStorage) {
		for (const target of [globalThis, globalThis.window] as Array<
			Record<string, unknown>
		>) {
			if (target && target.localStorage === undefined) {
				Object.defineProperty(target, "localStorage", {
					value: jsdomStorage,
					configurable: true,
					writable: true,
				});
			}
		}
	}
	return {
		useConversationsMock: vi.fn(),
		useModelsMock: vi.fn(),
		useProposalListMock: vi.fn(),
		useProposalSummaryMock: vi.fn(),
		useSearchParamsMock: vi.fn(),
		useChatMock: vi.fn(),
		canMock: vi.fn(),
		sendMock: vi.fn(),
	};
});

vi.mock("next/navigation", () => ({
	useSearchParams: useSearchParamsMock,
}));

vi.mock("@/lib/hooks/use-conversations", () => ({
	useConversations: useConversationsMock,
	useDeleteConversation: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/lib/hooks/use-chat", () => ({
	useChat: useChatMock,
}));

vi.mock("@/lib/hooks/use-models", () => ({
	useModels: useModelsMock,
	useModelSelection: () => ({
		items: [],
		current: undefined,
		setSelectedModel: vi.fn(),
	}),
}));

vi.mock("@/lib/hooks/use-organization-capabilities", () => ({
	useOrganizationCapabilities: () => ({
		can: canMock,
		isLoading: false,
		onboardingCompleted: true,
		isTeamWorkspace: false,
		organizationName: "测试工作台",
	}),
}));

vi.mock("@/lib/hooks/use-organizations", () => ({
	useCurrentOrganization: () => ({
		data: {
			id: "org-1",
			name: "测试工作台",
			onboardingCompleted: true,
			memberCount: 1,
		},
		isError: false,
	}),
}));

vi.mock("@/lib/hooks/use-proposals", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/lib/hooks/use-proposals")>();
	return {
		...actual,
		useProposalList: useProposalListMock,
		useProposalSummary: useProposalSummaryMock,
		useConfirmProposal: () => ({ mutateAsync: vi.fn(), isPending: false }),
		useDismissProposal: () => ({ mutateAsync: vi.fn(), isPending: false }),
		useBatchDismissProposals: () => ({ mutateAsync: vi.fn(), isPending: false }),
		useRecomputeProposal: () => ({ mutateAsync: vi.fn(), isPending: false }),
	};
});

vi.mock("@/lib/stores/chat-store", () => ({
	useChatStore: (
		selector: (s: {
			streamingIds: string[];
			selectedProposalId: string | null;
			setSelectedProposalId: (id: string | null) => void;
			setStreamStageSignal: (id: string, signal: unknown) => void;
		}) => unknown,
	) =>
		selector({
			streamingIds: [],
			selectedProposalId: null,
			setSelectedProposalId: vi.fn(),
			setStreamStageSignal: vi.fn(),
		}),
}));

describe("CollabWorkspace（双栏协作台兼容与上下文透传）", () => {
	const originalScrollIntoView = Element.prototype.scrollIntoView;

	beforeEach(() => {
		vi.clearAllMocks();
		Element.prototype.scrollIntoView = vi.fn();
		canMock.mockReturnValue(true);
		useChatMock.mockReturnValue({
			activeId: null,
			messages: [],
			isLoadingMessages: false,
			streamText: undefined,
			streamDraft: null,
			streamSteps: [],
			streamProposal: null,
			streamStageSignal: null,
			streamVerification: null,
			toolActive: false,
			activeToolName: null,
			anyStreaming: false,
			error: null,
			lastSentPrompt: null,
			selectConversation: vi.fn(),
			send: sendMock,
			stop: vi.fn(),
		});
		useSearchParamsMock.mockReturnValue(
			new URLSearchParams(
				"ctx=plan:plan_99&intent=plan_adjust&return=/plans/plan_99",
			),
		);
		useConversationsMock.mockReturnValue({
			data: { items: [] },
			isPending: false,
			error: null,
		});
		useModelsMock.mockReturnValue({
			data: { items: [], orgToolsEnabled: true },
			error: null,
		});
		useProposalListMock.mockReturnValue({ data: { items: [] } });
		useProposalSummaryMock.mockReturnValue({
			data: { pendingCount: 0, staleCount: 0, activeCount: 0, activeLimit: 20 },
		});
	});

	afterEach(() => {
		cleanup();
		Element.prototype.scrollIntoView = originalScrollIntoView;
	});

	it("保留全部既有 chat-* testid，渲染上下文返回链，并将上下文透传给 chat.send", () => {
		render(<CollabWorkspace />);

		expect(screen.getByTestId("chat-page")).toBeTruthy();
		expect(screen.getByTestId("chat-current-org").textContent).toContain(
			"测试工作台",
		);
		expect(screen.getByTestId("chat-org-tools-status").textContent).toBe(
			"组织只读与草稿工具已就绪",
		);
		expect(screen.getByTestId("collab-page-context-pill").textContent).toContain(
			"换汇计划详情",
		);
		expect(
			screen.getByTestId("collab-return-link").getAttribute("href"),
		).toBe("/plans/plan_99");

		const input = screen.getByTestId("chat-input") as HTMLTextAreaElement;
		fireEvent.change(input, { target: { value: "把目标调整到 12000 美元" } });
		fireEvent.click(screen.getByTestId("chat-send"));

		expect(sendMock).toHaveBeenCalledWith("把目标调整到 12000 美元", {
			pageContextType: "plan",
			pageContextId: "plan_99",
			explicitIntent: "plan_adjust",
		});
	});

	it("503 AI_NOT_CONFIGURED 保持温和降级态且不渲染红色报错条", () => {
		useConversationsMock.mockReturnValue({
			data: undefined,
			isPending: false,
			error: new ApiError("未配置", 503, "AI_NOT_CONFIGURED"),
		});

		render(<CollabWorkspace />);

		expect(screen.getByTestId("chat-service-unavailable")).toBeTruthy();
		expect(screen.getByText("当前环境尚未配置 AI 模型服务")).toBeTruthy();
		expect(screen.getByTestId("chat-org-tools-status").textContent).toBe(
			"AI 服务待配置",
		);
		expect(screen.queryByTestId("chat-error")).toBeNull();
		expect(
			(screen.getByTestId("chat-input") as HTMLTextAreaElement).disabled,
		).toBe(true);
	});

	it("lastSentPrompt 按会话隔离，且已绑定 Stage 1 预演单的消息不再重复渲染旧 PlanDraftCard", () => {
		const baseChat = {
			isLoadingMessages: false,
			streamText: undefined,
			streamDraft: null,
			streamSteps: [],
			streamProposal: null,
			streamStageSignal: null,
			streamVerification: null,
			toolActive: false,
			activeToolName: null,
			anyStreaming: false,
			error: null,
			selectConversation: vi.fn(),
			send: sendMock,
			stop: vi.fn(),
		};

		const msgDraftSample = {
			targetCurrency: "JPY",
			targetAmount: "120000",
			allocatedAmount: "10000",
			expectUseDate: "2027-01-31T00:00:00.000Z",
			latestPrepDate: "2027-01-27T00:00:00.000Z",
			prepLeadDays: 3,
			pacePreference: "balanced",
			name: "东京备款",
			installments: [
				{ seq: 1, scheduledAt: "2026-12-03T00:00:00.000Z", amount: "110000" },
			],
			caps: { allocatableBalance: "10000", maxAllocatable: "10000" },
		};

		useChatMock.mockReturnValue({
			...baseChat,
			activeId: "conv-1",
			messages: [
				{
					id: "m-stage1",
					role: "assistant",
					content: "已起草预演单",
					createdAt: "2026-12-02T00:00:00.000Z",
					planDraft: msgDraftSample,
				},
				{
					id: "m-r2-only",
					role: "assistant",
					content: "纯 R2 草稿消息",
					createdAt: "2026-12-02T00:01:00.000Z",
					planDraft: msgDraftSample,
				},
			],
		});
		useProposalListMock.mockReturnValue({
			data: {
				items: [
					{
						id: "prop-s1",
						organizationId: "org-1",
						conversationId: "conv-1",
						messageId: "m-stage1",
						kind: "PLAN_CREATE",
						status: "CONFIRMED",
						inputPayload: {},
						previewSnapshot: {
							kind: "PLAN_CREATE",
							name: "东京备款",
							targetCurrency: "JPY",
							targetAmount: "150000.0000",
							allocatedAmount: "10000.0000",
							expectUseDate: "2027-01-31T00:00:00.000Z",
							latestPrepDate: "2027-01-27T00:00:00.000Z",
							installments: [],
						},
						baseRevisions: { JPY: "1" },
						expiresAt: "2026-12-03T00:00:00.000Z",
						createdAt: "2026-12-02T00:00:00.000Z",
					},
				],
			},
		});

		const { rerender } = render(<CollabWorkspace />);

		// m-stage1 被 Stage 1 预演单接管，因此全页只有 m-r2-only 渲染 1 张 PlanDraftCard
		expect(screen.getAllByTestId("plan-draft-card")).toHaveLength(1);

		// 在 conv-1 报错态且无活跃/选中提案时存在重试按钮且可重发原问题
		useChatMock.mockReturnValue({
			...baseChat,
			activeId: "conv-1",
			messages: [],
			error: "上游超时",
			lastSentPrompt: "conv-1 问题",
		});
		useProposalListMock.mockReturnValue({ data: { items: [] } });
		rerender(<CollabWorkspace />);
		const retryBtn = screen.getByTestId("proposal-stage-error-retry");
		expect(retryBtn).toBeTruthy();
		fireEvent.click(retryBtn);
		expect(sendMock).toHaveBeenCalledWith(
			"conv-1 问题",
			expect.anything(),
		);

		// 切到 conv-2 且处于报错态时，不应出现来自 conv-1 的重试按钮
		useChatMock.mockReturnValue({
			...baseChat,
			activeId: "conv-2",
			messages: [],
			error: "上游超时",
			lastSentPrompt: null,
		});
		useProposalListMock.mockReturnValue({ data: { items: [] } });
		rerender(<CollabWorkspace />);

		expect(screen.queryByTestId("proposal-stage-error-retry")).toBeNull();
	});

	it("新建会话晋升（null -> real convId）时 chatStore 自动迁移 lastSentPrompt", async () => {
		const actualStore = await vi.importActual<
			typeof import("@/lib/stores/chat-store")
		>("@/lib/stores/chat-store");
		const store = actualStore.useChatStore;
		store.getState().resetRuntime();
		store.getState().setLastSentPrompt(null, "帮我换 500 美元");
		expect(store.getState().newChatLastSentPrompt).toBe("帮我换 500 美元");

		store.getState().promoteStream("conv-promoted");
		expect(store.getState().newChatLastSentPrompt).toBeNull();
		expect(store.getState().lastSentPrompts["conv-promoted"]).toBe(
			"帮我换 500 美元",
		);
	});

	it("VIEWER 等无 agent.draft 权限角色保留「组织只读工具已就绪（无草稿保存权限）」状态文案", () => {
		canMock.mockImplementation((perm: string) => perm !== "agent.draft");
		render(<CollabWorkspace />);

		expect(screen.getByTestId("chat-org-tools-status").textContent).toBe(
			"组织只读工具已就绪（无草稿保存权限）",
		);
	});
});
