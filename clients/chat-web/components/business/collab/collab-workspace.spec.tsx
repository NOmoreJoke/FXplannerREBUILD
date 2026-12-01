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
	sendMock,
} = vi.hoisted(() => ({
	useConversationsMock: vi.fn(),
	useModelsMock: vi.fn(),
	useProposalListMock: vi.fn(),
	useProposalSummaryMock: vi.fn(),
	useSearchParamsMock: vi.fn(),
	sendMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
	useSearchParams: useSearchParamsMock,
}));

vi.mock("@/lib/hooks/use-conversations", () => ({
	useConversations: useConversationsMock,
	useDeleteConversation: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/lib/hooks/use-chat", () => ({
	useChat: () => ({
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
		selectConversation: vi.fn(),
		send: sendMock,
		stop: vi.fn(),
	}),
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
		can: () => true,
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
	beforeEach(() => {
		vi.clearAllMocks();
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
		expect(screen.queryByTestId("chat-error")).toBeNull();
		expect(
			(screen.getByTestId("chat-input") as HTMLTextAreaElement).disabled,
		).toBe(true);
	});
});
