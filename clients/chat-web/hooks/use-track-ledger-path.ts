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
 * 组织切换时将基线归位 `/home`，并锁定切换时刻仍停留在地址栏上的旧组织路径，
 * 直到用户真正导航离开或切回有效新路径后才再次记录（防跨组织误回跳旧动态详情页）。
 */
export function useTrackLedgerPath(pathname: string): void {
	const orgId = useActiveOrgId();
	const prevOrgIdRef = useRef<string | null>(orgId);
	const blockedPathOnSwitchRef = useRef<{
		orgId: string;
		pathname: string;
	} | null>(null);
	const setLastLedgerPath = useChatStore((s) => s.setLastLedgerPath);

	useEffect(() => {
		if (prevOrgIdRef.current !== orgId) {
			prevOrgIdRef.current = orgId;
			blockedPathOnSwitchRef.current = orgId ? { orgId, pathname } : null;
			setLastLedgerPath("/home", orgId);
			return;
		}
		if (!orgId) {
			blockedPathOnSwitchRef.current = null;
			setLastLedgerPath("/home", null);
			return;
		}
		const blocked = blockedPathOnSwitchRef.current;
		if (blocked && blocked.orgId === orgId && blocked.pathname === pathname) {
			return;
		}
		blockedPathOnSwitchRef.current = null;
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
