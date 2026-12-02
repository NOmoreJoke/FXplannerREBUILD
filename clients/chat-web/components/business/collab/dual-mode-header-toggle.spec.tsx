import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { DualModeHeaderToggle } from "./dual-mode-header-toggle";

const { usePathnameMock, useProposalSummaryMock, useActiveOrgIdMock } = vi.hoisted(
	() => ({
		usePathnameMock: vi.fn(),
		useProposalSummaryMock: vi.fn(),
		useActiveOrgIdMock: vi.fn(),
	}),
);

vi.mock("next/navigation", () => ({
	usePathname: usePathnameMock,
}));

vi.mock("@/lib/hooks/use-active-org", () => ({
	useActiveOrgId: useActiveOrgIdMock,
}));

vi.mock("@/lib/hooks/use-proposals", () => ({
	useProposalSummary: useProposalSummaryMock,
}));

vi.mock("@/lib/stores/chat-store", () => ({
	useChatStore: (
		selector: (state: {
			lastLedgerPath: string;
			lastLedgerPathOrgId: string | null;
			setLastLedgerPath: (p: string, orgId?: string | null) => void;
		}) => unknown,
	) =>
		selector({
			lastLedgerPath: "/plans",
			lastLedgerPathOrgId: "org-1",
			setLastLedgerPath: vi.fn(),
		}),
}));

describe("DualModeHeaderToggle（A1 顶栏双模式切换）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useActiveOrgIdMock.mockReturnValue("org-1");
	});

	afterEach(() => {
		cleanup();
	});

	it("账本页展示 Jade 待确认数字徽标并记忆同组织账本链接", () => {
		usePathnameMock.mockReturnValue("/plans");
		useProposalSummaryMock.mockReturnValue({
			data: { pendingCount: 2, staleCount: 1, activeCount: 3, activeLimit: 20 },
		});

		render(<DualModeHeaderToggle />);

		expect(
			screen.getByTestId("dual-mode-ledger-tab").getAttribute("aria-current"),
		).toBe("page");
		expect(
			screen.getByTestId("dual-mode-ledger-tab").getAttribute("href"),
		).toBe("/plans");
		expect(screen.getByTestId("dual-mode-proposal-badge").textContent).toBe("3");
		expect(screen.queryByTestId("dual-mode-limit-badge")).toBeNull();
	});

	it("达到 20 条上限时展示 20 已满琥珀签且知禾协作高亮", () => {
		usePathnameMock.mockReturnValue("/chat");
		useProposalSummaryMock.mockReturnValue({
			data: {
				pendingCount: 20,
				staleCount: 0,
				activeCount: 20,
				activeLimit: 20,
			},
		});

		render(<DualModeHeaderToggle />);

		expect(
			screen.getByTestId("dual-mode-collab-tab").getAttribute("aria-current"),
		).toBe("page");
		expect(screen.getByTestId("dual-mode-limit-badge").textContent).toBe(
			"20 已满",
		);
	});

	it("切换组织后 lastLedgerPath 归属于旧组织时，账本返回链接回退至 /home", () => {
		useActiveOrgIdMock.mockReturnValue("org-2");
		usePathnameMock.mockReturnValue("/chat");
		useProposalSummaryMock.mockReturnValue({
			data: { pendingCount: 0, staleCount: 0, activeCount: 0, activeLimit: 20 },
		});

		render(<DualModeHeaderToggle />);

		expect(
			screen.getByTestId("dual-mode-ledger-tab").getAttribute("href"),
		).toBe("/home");
	});
});
