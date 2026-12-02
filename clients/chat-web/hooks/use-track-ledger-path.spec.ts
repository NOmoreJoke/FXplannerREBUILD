import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useChatStore } from "@/lib/stores/chat-store";
import { useTrackLedgerPath } from "./use-track-ledger-path";

const { useActiveOrgIdMock } = vi.hoisted(() => {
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
		useActiveOrgIdMock: vi.fn<() => string | null>(),
	};
});

vi.mock("@/lib/hooks/use-active-org", () => ({
	useActiveOrgId: useActiveOrgIdMock,
}));

describe("useTrackLedgerPath（跨组织路由隔离与回跳基线重置）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		useChatStore.getState().resetRuntime();
		useActiveOrgIdMock.mockReturnValue("org-1");
	});

	it("切组织时不把旧组织动态详情页记入新组织，直到真正导航离开", () => {
		let currentPath = "/plans/plan-org-1";
		const { rerender } = renderHook(({ pathname }) => useTrackLedgerPath(pathname), {
			initialProps: { pathname: currentPath },
		});

		expect(useChatStore.getState().lastLedgerPath).toBe("/plans/plan-org-1");
		expect(useChatStore.getState().lastLedgerPathOrgId).toBe("org-1");

		// 组织切换到 org-2（URL 尚未改变，且后续发生页内重渲染）
		useActiveOrgIdMock.mockReturnValue("org-2");
		rerender({ pathname: currentPath });

		expect(useChatStore.getState().lastLedgerPath).toBe("/home");
		expect(useChatStore.getState().lastLedgerPathOrgId).toBe("org-2");

		// 同路径再次重渲染依然不得将旧组织的 /plans/plan-org-1 写入 org-2
		rerender({ pathname: currentPath });
		expect(useChatStore.getState().lastLedgerPath).toBe("/home");
		expect(useChatStore.getState().lastLedgerPathOrgId).toBe("org-2");

		// 用户真正导航到 org-2 下的有效路径后恢复记忆
		currentPath = "/accounts";
		rerender({ pathname: currentPath });
		expect(useChatStore.getState().lastLedgerPath).toBe("/accounts");
		expect(useChatStore.getState().lastLedgerPathOrgId).toBe("org-2");
	});
});
