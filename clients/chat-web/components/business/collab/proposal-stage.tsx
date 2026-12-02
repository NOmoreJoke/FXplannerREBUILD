"use client";

import { useState } from "react";
import Link from "next/link";
import {
	AlertCircle,
	Check,
	CircleAlert,
	Loader2,
	ShieldAlert,
	Sparkles,
	Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ApiError } from "@/lib/api/client";
import type {
	ZhiheStageSignal,
	ZhiheStepEvent,
	ZhiheVerification,
} from "@/lib/api/chat";
import type { ProposalStaleData, ProposalView } from "@/lib/api/proposals";
import { safeRedirectPath } from "@/lib/auth/safe-redirect-path";
import { useOrganizationCapabilities } from "@/lib/hooks/use-organization-capabilities";
import {
	selectActiveProposals,
	useBatchDismissProposals,
} from "@/lib/hooks/use-proposals";
import { ProposalCard } from "./proposal-card";
import { ProposalQueueBar } from "./proposal-queue-bar";

export interface ProposalStageProps {
	proposals: readonly ProposalView[];
	selectedProposalId: string | null;
	onSelectProposal: (id: string) => void;
	onClearStageSignal?: () => void;
	anyStreaming: boolean;
	streamSteps: readonly ZhiheStepEvent[];
	streamProposal: ProposalView | null;
	streamStageSignal: ZhiheStageSignal | null;
	streamVerification?: ZhiheVerification | null;
	streamError: string | null;
	orgToolsEnabled: boolean;
	activeLimit: number;
	onQuickPrompt?: (prompt: string) => void;
	onRetryLastError?: () => void;
}

const DEFAULT_PROMPTS = [
	"查一下今天美元兑人民币参考汇率",
	"我手头外币还能对上哪些换汇计划缺口",
	"帮我起草一笔 10,000 美元换汇计划预演单",
];

/**
 * 知禾存折检视台（Stage 1 · W43；design-harness/components/screens/collab-proposal-stage.md）。
 *
 * 覆盖全 11 态：idle / running(3 步进度条) / pending / stale / confirmed /
 * dismissed / superseded / expired / invalidated / legacy / limit(20 满批量清理) /
 * noperm / onboarding_required / org_tools_disabled / error。
 */
export function ProposalStage({
	proposals,
	selectedProposalId,
	onSelectProposal,
	onClearStageSignal,
	anyStreaming,
	streamSteps,
	streamProposal,
	streamStageSignal,
	streamVerification = null,
	streamError,
	orgToolsEnabled,
	activeLimit,
	onQuickPrompt,
	onRetryLastError,
}: ProposalStageProps) {
	const { can, onboardingCompleted, isTeamWorkspace, baseCurrency } =
		useOrganizationCapabilities();
	const canDraft = can("agent.draft");
	const activeProposals = selectActiveProposals(proposals);

	const [limitModeManual, setLimitModeManual] = useState<{
		limit: number;
		activeCount: number;
	} | null>(null);
	const [checkedIds, setCheckedIds] = useState<string[]>([]);
	const [batchError, setBatchError] = useState<string | null>(null);
	const [staleByProposalId, setStaleByProposalId] = useState<
		Record<string, ProposalStaleData>
	>({});
	const batchDismiss = useBatchDismissProposals();

	const activeSelectedId =
		proposals.find((p) => p.id === selectedProposalId)?.id ??
		streamProposal?.id ??
		activeProposals[0]?.id ??
		proposals[0]?.id ??
		null;

	const displayedProposal =
		proposals.find((p) => p.id === activeSelectedId) ??
		(streamProposal && streamProposal.id === activeSelectedId
			? streamProposal
			: null) ??
		null;

	const remainingActiveCount = displayedProposal
		? activeProposals.filter((p) => p.id !== displayedProposal.id).length
		: activeProposals.length;

	// 一旦清理后活跃数低于上限，自动退出 20-cap 粘滞状态；上限优先取后端信号 meta.limit
	const rawSignalLimit = streamStageSignal?.meta?.limit;
	const signalLimit =
		typeof rawSignalLimit === "number" &&
		Number.isFinite(rawSignalLimit) &&
		rawSignalLimit > 0
			? rawSignalLimit
			: activeLimit;
	const effectiveLimit = limitModeManual?.limit ?? signalLimit;
	const isUnderLimitAfterCleanup = activeProposals.length < effectiveLimit;
	const isLimitSignal =
		limitModeManual !== null ||
		(streamStageSignal?.state === "limit" && !isUnderLimitAfterCleanup);
	const effectiveStageSignal =
		streamStageSignal?.state === "limit" && isUnderLimitAfterCleanup
			? null
			: streamStageSignal;
	const showThinking =
		anyStreaming && streamSteps.length > 0 && streamProposal === null;

	const handleSelectFromQueue = (id: string) => {
		setLimitModeManual(null);
		onClearStageSignal?.();
		onSelectProposal(id);
	};

	const toggleChecked = (id: string) => {
		setCheckedIds((prev) =>
			prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
		);
	};

	const handleBatchDismiss = async () => {
		if (!canDraft || checkedIds.length === 0) return;
		setBatchError(null);
		try {
			await batchDismiss.mutateAsync(checkedIds);
			setCheckedIds([]);
			setLimitModeManual(null);
			onClearStageSignal?.();
		} catch (error: unknown) {
			setBatchError(
				error instanceof ApiError && error.message
					? error.message
					: "批量收起失败，请稍后重试（你的账本没有任何变化）",
			);
		}
	};

	const signalRedirectRaw = streamStageSignal?.meta?.safeRedirect;
	const signalRedirect =
		typeof signalRedirectRaw === "string"
			? safeRedirectPath(signalRedirectRaw)
			: undefined;

	return (
		<aside
			data-testid="proposal-stage"
			className="flex h-full min-h-0 flex-col bg-neutral-note/40"
		>
			<div className="flex items-center justify-between border-b border-fact bg-surface-fact px-4 py-3">
				<div className="flex items-center gap-2">
					<Sparkles className="size-4 text-brand" aria-hidden="true" />
					<h2 className="text-sm font-semibold text-ink-900">备款检视台</h2>
				</div>
				<span className="text-[11px] text-ink-500 tabular-nums">
					{activeProposals.length > 0
						? `待核对 ${activeProposals.length} / ${activeLimit}`
						: "所有改动先在此预演"}
				</span>
			</div>

			{/* B1 条件队列栏：活跃 >= 2 始终保持可见切换（不因 signal/error 失联），<= 1 完全隐藏 */}
			<ProposalQueueBar
				proposals={activeProposals}
				selectedId={activeSelectedId}
				onSelect={handleSelectFromQueue}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto p-4">
				{showThinking ? (
					<div
						data-testid="proposal-stage-thinking"
						className="rounded-2xl border-proposal bg-surface-paper p-5"
					>
						<div className="flex items-center gap-2 text-sm font-medium text-ink-900">
							<Loader2
								className="size-4 animate-spin text-brand"
								aria-hidden="true"
							/>
							<span>知禾试算中 · 确认前不会改动账本</span>
						</div>
						<ol className="mt-4 space-y-2.5 text-xs">
							{streamSteps.map((step) => (
								<li
									key={step.step}
									className="flex items-center gap-2.5 text-ink-700"
								>
									<span className="inline-flex size-5 items-center justify-center rounded-full border border-fact bg-surface-fact text-[11px] font-medium tabular-nums">
										{step.state === "done" ? (
											<Check className="size-3 text-brand" aria-hidden="true" />
										) : (
											step.step
										)}
									</span>
									<span>{step.label}</span>
								</li>
							))}
						</ol>
					</div>
				) : isLimitSignal ? (
					<div
						data-testid="proposal-stage-limit"
						className="space-y-4 rounded-2xl border border-caution bg-caution p-5 text-caution"
					>
						<div className="flex items-start gap-2">
							<AlertCircle
								className="mt-0.5 size-4 shrink-0"
								aria-hidden="true"
							/>
							<div>
								<h3 className="text-sm font-semibold">
									活跃预演单已达 {effectiveLimit} 条上限
								</h3>
								<p className="mt-1 text-xs leading-relaxed">
									{streamStageSignal?.message ||
										"为保护你的待确认草稿，系统不会静默删除任何旧预演单；你的正式账本没有任何变化。请先批量收起几条不再需要的草稿后再继续起草。"}
								</p>
							</div>
						</div>

						{batchError ? (
							<p
								role="alert"
								data-testid="limit-batch-error"
								className="rounded-lg border border-danger bg-danger px-3 py-2 text-xs text-danger"
							>
								{batchError}
							</p>
						) : null}

						{activeProposals.length > 0 && canDraft ? (
							<div className="space-y-2 rounded-xl border border-caution bg-surface-fact p-3 text-ink-800">
								{activeProposals.map((item) => {
									const checked = checkedIds.includes(item.id);
									return (
										<label
											key={item.id}
											className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs hover:bg-neutral-note"
										>
											<span className="flex items-center gap-2">
												<input
													type="checkbox"
													checked={checked}
													onChange={() => toggleChecked(item.id)}
													data-testid={`limit-dismiss-checkbox-${item.id}`}
												/>
												<span className="font-medium text-ink-900">
													{item.kind === "PLAN_CREATE"
														? "新建换汇计划"
														: "调整换汇计划"}
												</span>
											</span>
											<span className="text-[11px] text-ink-500">
												{item.status === "STALE" ? "需核对更新" : "待确认"}
											</span>
										</label>
									);
								})}
								<div className="flex items-center justify-between gap-2 pt-2">
									<Button
										type="button"
										size="sm"
										data-testid="limit-batch-dismiss-button"
										disabled={
											checkedIds.length === 0 || batchDismiss.isPending
										}
										onClick={() => void handleBatchDismiss()}
										className="bg-ink-900 text-xs text-white hover:bg-ink-900/90"
									>
										<Trash2 className="mr-1.5 size-3.5" aria-hidden="true" />
										{batchDismiss.isPending
											? "收起中…"
											: `批量收起所选（${checkedIds.length}）`}
									</Button>
									{limitModeManual ? (
										<button
											type="button"
											onClick={() => setLimitModeManual(null)}
											className="text-xs text-ink-600 underline"
										>
											返回卡片
										</button>
									) : null}
								</div>
							</div>
						) : null}
					</div>
				) : effectiveStageSignal ? (
					<div
						data-testid="proposal-stage-signal"
						className="rounded-2xl border border-neutral-note bg-surface-fact p-5"
					>
						<div className="flex items-start gap-2.5">
							<ShieldAlert
								className="mt-0.5 size-4 shrink-0 text-ink-700"
								aria-hidden="true"
							/>
							<div className="space-y-2">
								<h3 className="text-sm font-semibold text-ink-900">
									{effectiveStageSignal.state === "onboarding_required"
										? "需要先完成首次建账"
										: effectiveStageSignal.state === "org_tools_disabled"
											? "账本工具暂未开启"
											: isTeamWorkspace
												? "当前团队角色权限边界"
												: "当前操作未生成预演单"}
								</h3>
								<p className="text-xs leading-relaxed text-ink-600">
									{effectiveStageSignal.message}
								</p>
								<p className="text-[11px] text-ink-500">
									你的正式账本没有任何变化。
								</p>
								<div className="flex flex-wrap items-center gap-2 pt-1">
									{effectiveStageSignal.state === "onboarding_required" ? (
										<Link
											href="/onboarding"
											className="inline-block rounded-lg bg-ink-900 px-3 py-1.5 text-xs font-medium text-white"
										>
											前往首次建账
										</Link>
									) : signalRedirect ? (
										<Link
											href={signalRedirect}
											data-testid="proposal-signal-redirect"
											className="inline-block rounded-lg bg-ink-900 px-3 py-1.5 text-xs font-medium text-white"
										>
											前往对应页面操作
										</Link>
									) : null}
									{activeProposals.length > 0 ? (
										<button
											type="button"
											onClick={() => onClearStageSignal?.()}
											className="text-xs text-ink-600 underline"
										>
											查看待核对预演单（{activeProposals.length}）
										</button>
									) : null}
								</div>
							</div>
						</div>
					</div>
				) : streamError !== null && displayedProposal === null ? (
					<div
						data-testid="proposal-stage-error"
						className="rounded-2xl border border-danger bg-danger p-5 text-danger"
					>
						<div className="flex items-start gap-2">
							<CircleAlert
								className="mt-0.5 size-4 shrink-0"
								aria-hidden="true"
							/>
							<div className="space-y-2">
								<h3 className="text-sm font-semibold">
									还没有生成预演单，你的账本没有任何变化
								</h3>
								<p className="text-xs leading-relaxed">{streamError}</p>
								<div className="flex flex-wrap items-center gap-2 pt-1">
									{onRetryLastError ? (
										<Button
											type="button"
											size="sm"
											data-testid="proposal-stage-error-retry"
											onClick={onRetryLastError}
											className="bg-ink-900 text-xs text-white hover:bg-ink-900/90"
										>
											重新试算
										</Button>
									) : null}
									<Link
										href="/plans/new"
										className="inline-block rounded-lg border border-fact bg-surface-fact px-3 py-1.5 text-xs font-medium text-ink-800"
									>
										去常规表单手动记一笔
									</Link>
								</div>
							</div>
						</div>
					</div>
				) : displayedProposal !== null ? (
					<div className="space-y-2.5">
						<ProposalCard
							key={displayedProposal.id}
							proposal={displayedProposal}
							persistedStaleDetail={staleByProposalId[displayedProposal.id] ?? null}
							remainingActiveCount={remainingActiveCount}
							onStaleDetected={(id, detail) =>
								setStaleByProposalId((prev) => ({ ...prev, [id]: detail }))
							}
							onClearStale={(id) =>
								setStaleByProposalId((prev) => {
									if (!(id in prev)) return prev;
									const next = { ...prev };
									delete next[id];
									return next;
								})
							}
							onLimitExceeded={(limit, activeCount) =>
								setLimitModeManual({ limit, activeCount })
							}
							onSelectProposal={handleSelectFromQueue}
							onGoNextActive={() => {
								const nextActive = activeProposals.find(
									(item) => item.id !== displayedProposal.id,
								);
								if (nextActive) {
									handleSelectFromQueue(nextActive.id);
								}
							}}
						/>
						{streamVerification ? (
							<div
								data-testid="proposal-verification-badge"
								className="flex items-center justify-end gap-1 text-[11px] text-ink-500"
							>
								<Check className="size-3 text-brand" aria-hidden="true" />
								<span>
									已通过确定性规则核验
									{streamVerification.fallbackUsed ? "（事实模板收敛）" : ""}
								</span>
							</div>
						) : null}
					</div>
				) : (
					<div
						data-testid="proposal-stage-idle"
						className="space-y-4 rounded-2xl border border-fact bg-surface-fact p-5"
					>
						<div className="rounded-xl border border-fact bg-neutral-note p-3 text-xs">
							<div className="flex items-center justify-between gap-2">
								<span className="font-medium text-ink-900">账本实况简报</span>
								<span className="text-[11px] text-ink-500">
									真实余额与进度 · 非估计值
								</span>
							</div>
							<p className="mt-1 text-[11px] text-ink-600">
								{onboardingCompleted
									? `本位币：${baseCurrency ?? "CNY"} · 当前暂无待核对预演单`
									: "尚未完成首次建账，建账后可按真实余额试算计划缺口"}
							</p>
						</div>

						<div className="space-y-1.5">
							<h3 className="font-serif text-base font-medium text-ink-900">
								先试算，确认再记入账本
							</h3>
							<p className="text-xs leading-relaxed text-ink-600">
								知禾会基于真实余额、排期与汇率为你起草备款预演单；未点绿色「确认记入账本」前，不会写入任何正式数据。
							</p>
						</div>

						{!onboardingCompleted ? (
							<div className="rounded-xl border border-caution bg-caution p-3 text-xs text-caution">
								当前工作台尚未完成首次建账，可先前往{" "}
								<Link href="/onboarding" className="font-semibold underline">
									首次建账向导
								</Link>{" "}
								配置本位币与初始持仓。
							</div>
						) : !orgToolsEnabled ? (
							<div className="rounded-xl border border-neutral-note bg-neutral-note p-3 text-xs text-ink-600">
								账本只读与起草工具当前未开放，仍可使用公共汇率问答。
							</div>
						) : !canDraft && isTeamWorkspace ? (
							<div className="rounded-xl border border-neutral-note bg-neutral-note p-3 text-xs text-ink-600">
								当前成员角色仅支持只读问答与查看，无法起草写入账本的预演单。
							</div>
						) : null}

						{onQuickPrompt ? (
							<div className="space-y-2 pt-1">
								<div className="text-[11px] font-medium text-ink-500">
									试试这样开口：
								</div>
								<div className="flex flex-col gap-1.5">
									{DEFAULT_PROMPTS.map((prompt) => (
										<button
											key={prompt}
											type="button"
											onClick={() => onQuickPrompt(prompt)}
											className="rounded-xl border border-fact bg-surface-paper px-3 py-2 text-left text-xs text-ink-700 transition-colors hover:border-ink-400 hover:text-ink-900"
										>
											{prompt}
										</button>
									))}
								</div>
							</div>
						) : null}
					</div>
				)}
			</div>
		</aside>
	);
}
