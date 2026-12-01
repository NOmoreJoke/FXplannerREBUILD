"use client";

import { useEffect } from "react";
import { safeRedirectPath } from "@/lib/auth/safe-redirect-path";
import { useChatStore } from "@/lib/stores/chat-store";

const NON_LEDGER_PREFIXES = [
	"/chat",
	"/login",
	"/register",
	"/invitations",
	"/data-requests",
];

/**
 * 在用户浏览非对话区受保护路由时，记住最近一次账本路径；
 * 顶栏 `知禾协作 → 账本` 切换可直接回到原账本页面（仅内存态，兜底 /home）。
 */
export function useTrackLedgerPath(pathname: string): void {
	const setLastLedgerPath = useChatStore((s) => s.setLastLedgerPath);

	useEffect(() => {
		const safe = safeRedirectPath(pathname);
		if (!safe) return;
		if (
			NON_LEDGER_PREFIXES.some(
				(prefix) => safe === prefix || safe.startsWith(`${prefix}/`),
			)
		) {
			return;
		}
		setLastLedgerPath(safe);
	}, [pathname, setLastLedgerPath]);
}
