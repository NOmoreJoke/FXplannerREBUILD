"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { BookOpen, Sparkles } from "lucide-react";
import { useTrackLedgerPath } from "@/hooks/use-track-ledger-path";
import { safeRedirectPath } from "@/lib/auth/safe-redirect-path";
import { useActiveOrgId } from "@/lib/hooks/use-active-org";
import { useProposalSummary } from "@/lib/hooks/use-proposals";
import { useChatStore } from "@/lib/stores/chat-store";
import { cn } from "@/lib/utils";

/**
 * 顶栏双模式分栏切换（Stage 1 · W43；锁定方案 A1）。
 *
 * - 左段「账本」：跳转回当前组织下最近一次访问的账本路由（lastLedgerPath，安全兜底 /home）；
 * - 右段「知禾协作」：跳转 /chat；挂载后端实时活跃预演单计数角标：
 *   - 0 < activeCount < activeLimit → bg-brand Jade 计数徽标；
 *   - activeCount >= activeLimit → bg-caution 琥珀「20 已满」提示签。
 */
export function DualModeHeaderToggle() {
	const pathname = usePathname();
	const activeOrgId = useActiveOrgId();
	useTrackLedgerPath(pathname);

	const lastLedgerPath = useChatStore((s) => s.lastLedgerPath);
	const lastLedgerPathOrgId = useChatStore((s) => s.lastLedgerPathOrgId);
	const ledgerHref =
		activeOrgId !== null && lastLedgerPathOrgId === activeOrgId
			? (safeRedirectPath(lastLedgerPath) ?? "/home")
			: "/home";
	const isCollabMode =
		pathname === "/chat" || pathname.startsWith("/chat/");

	const { data: summary } = useProposalSummary();
	const activeCount = summary?.activeCount ?? 0;
	const activeLimit = summary?.activeLimit ?? 20;
	const isLimitReached = activeCount >= activeLimit && activeLimit > 0;

	return (
		<nav
			aria-label="工作模式切换"
			data-testid="dual-mode-toggle"
			className="inline-flex items-center rounded-full border border-fact bg-neutral-note p-0.5 text-xs"
		>
			<Link
				href={ledgerHref}
				data-testid="dual-mode-ledger-tab"
				aria-current={!isCollabMode ? "page" : undefined}
				className={cn(
					"inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-medium transition-colors whitespace-nowrap",
					!isCollabMode
						? "bg-ink-900 text-white shadow-xs"
						: "text-ink-600 hover:text-ink-900",
				)}
			>
				<BookOpen className="size-3.5 shrink-0" aria-hidden="true" />
				<span>账本</span>
			</Link>
			<Link
				href="/chat"
				data-testid="dual-mode-collab-tab"
				aria-current={isCollabMode ? "page" : undefined}
				className={cn(
					"inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-medium transition-colors whitespace-nowrap",
					isCollabMode
						? "bg-ink-900 text-white shadow-xs"
						: "text-ink-600 hover:text-ink-900",
				)}
			>
				<Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
				<span>知禾协作</span>
				{isLimitReached ? (
					<span
						data-testid="dual-mode-limit-badge"
						className="rounded-full border border-caution bg-caution px-1.5 py-0.5 text-[10px] leading-none font-semibold text-caution tabular-nums"
					>
						{activeLimit} 已满
					</span>
				) : activeCount > 0 ? (
					<span
						data-testid="dual-mode-proposal-badge"
						className="inline-flex min-w-4 items-center justify-center rounded-full bg-brand px-1.5 py-0.5 text-[10px] leading-none font-semibold text-white tabular-nums"
					>
						{activeCount}
					</span>
				) : null}
			</Link>
		</nav>
	);
}
