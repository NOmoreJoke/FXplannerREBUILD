"use client";

import { useEffect, useRef } from "react";
import { safeRedirectPath } from "@/lib/auth/safe-redirect-path";
import { useActiveOrgId } from "@/lib/hooks/use-active-org";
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
 * 组织切换时将基线归位 `/home`，不让跨组织路由边界重挂载误记旧组织动态详情页（如 /plans/<oldId>）。
 */
export function useTrackLedgerPath(pathname: string): void {
	const orgId = useActiveOrgId();
	const prevOrgIdRef = useRef<string | null>(orgId);
	const setLastLedgerPath = useChatStore((s) => s.setLastLedgerPath);

	useEffect(() => {
		if (prevOrgIdRef.current !== orgId) {
			prevOrgIdRef.current = orgId;
			setLastLedgerPath("/home", orgId);
			return;
		}
		if (!orgId) {
			setLastLedgerPath("/home", null);
			return;
		}
		const safe = safeRedirectPath(pathname);
		if (!safe) return;
		if (
			NON_LEDGER_PREFIXES.some(
				(prefix) => safe === prefix || safe.startsWith(`${prefix}/`),
			)
		) {
			return;
		}
		setLastLedgerPath(safe, orgId);
	}, [orgId, pathname, setLastLedgerPath]);
}
