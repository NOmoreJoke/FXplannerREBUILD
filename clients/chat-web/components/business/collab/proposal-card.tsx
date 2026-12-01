"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import {
	AlertTriangle,
	ArrowUpRight,
	CheckCircle2,
	Clock,
	FileCheck2,
	RefreshCw,
} from "lucide-react";
import { PermissionHint } from "@/components/base";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useDebouncedProposalPreview } from "@/hooks/use-debounced-proposal-preview";
import { ApiError } from "@/lib/api/client";
import {
	extractProposalLimitData,
	extractProposalStaleData,
	parsePlanAdjustPayload,
	parsePlanCreatePayload,
	parsePlanPreviewSnapshot,
	type PlanPacePreference,
	type ProposalPreviewDiffItem,
	type ProposalStaleData,
	type ProposalView,
} from "@/lib/api/proposals";
import { useOrganizationCapabilities } from "@/lib/hooks/use-organization-capabilities";
import {
	useConfirmProposal,
	useDismissProposal,
	useRecomputeProposal,
} from "@/lib/hooks/use-proposals";
import { cn } from "@/lib/utils";

const PACE_OPTIONS: ReadonlyArray<{
	value: PlanPacePreference;
	label: string;
}> = [
	{ value: "conservative", label: "安心（首批 50%）" },
	{ value: "balanced", label: "均衡（三等分）" },
	{ value: "aggressive", label: "主动（首批 20%）" },
];

export interface ProposalCardProps {
	proposal: ProposalView;
	onLimitExceeded?: (limit: number, activeCount: number) => void;
	onSelectProposal?: (proposalId: string) => void;
}

function formatDateInput(iso: string | null | undefined): string {
	if (!iso) return "";
	return iso.slice(0, 10);
}

/**
 * 存折风知禾预演单卡片（design-harness/components/patterns/proposal-surface.md）。
 *
 * 状态语义：
 * - PENDING / STALE：虚线边线 `border-proposal` + 暖纸底 `bg-surface-paper` + 唯一绿钮 `bg-commit`；
 * - STALE / 409 PROPOSAL_STALE：展示前后变更对照表，必须勾选「我已核对最新数字」解锁确认；
 * - CONFIRMED：原位转为左绿实线回执 `border-l-fact bg-surface-fact`，展示正式计划入口；
 * - EXPIRED / INVALIDATED / DISMISSED / LEGACY：清晰写明账本零变化，给出重新试算或新对话出口。
 */
export function ProposalCard({
	proposal,
	onLimitExceeded,
	onSelectProposal,
}: ProposalCardProps) {
	const { can, isTeamWorkspace, organizationName } =
		useOrganizationCapabilities();

	const parsedSnapshot = useMemo(
		() => parsePlanPreviewSnapshot(proposal.kind, proposal.previewSnapshot),
		[proposal.kind, proposal.previewSnapshot],
	);
	const initialCreate = useMemo(
		() =>
			proposal.kind === "PLAN_CREATE"
				? parsePlanCreatePayload(proposal.inputPayload)
				: null,
		[proposal.kind, proposal.inputPayload],
	);
	const initialAdjust = useMemo(
		() =>
			proposal.kind === "PLAN_ADJUST"
				? parsePlanAdjustPayload(proposal.inputPayload)
				: null,
		[proposal.kind, proposal.inputPayload],
	);

	// 表单受控草稿状态（切换 proposal 时通过父级 key 重挂载归零，零 useEffect）
	const [planName, setPlanName] = useState(() => initialCreate?.name ?? "");
	const [targetAmount, setTargetAmount] = useState(() =>
		proposal.kind === "PLAN_CREATE"
			? (initialCreate?.targetAmount ?? "")
			: (initialAdjust?.newTargetAmount ??
				(parsedSnapshot?.kind === "PLAN_ADJUST"
					? (parsedSnapshot.before?.targetAmount ?? "")
					: "")),
	);
	const [allocatedAmount, setAllocatedAmount] = useState(() =>
		proposal.kind === "PLAN_CREATE"
			? (initialCreate?.allocatedAmount ?? "0")
			: (initialAdjust?.newAllocAmount ??
				(parsedSnapshot?.kind === "PLAN_ADJUST"
					? (parsedSnapshot.before?.allocAmount ?? "0")
					: "0")),
	);
	const [expectUseDate, setExpectUseDate] = useState(() =>
		formatDateInput(initialCreate?.expectUseDate),
	);
	const [prepLeadDays, setPrepLeadDays] = useState(() => {
		if (proposal.kind === "PLAN_CREATE") {
			return String(initialCreate?.prepLeadDays ?? 3);
		}
		if (initialAdjust?.prepLeadDays !== undefined) {
			return String(initialAdjust.prepLeadDays);
		}
		if (parsedSnapshot?.kind === "PLAN_ADJUST" && parsedSnapshot.before) {
			return String(parsedSnapshot.before.prepLeadDays);
		}
		return "3";
	});
	const [pacePreference, setPacePreference] = useState<PlanPacePreference>(
		() => {
			if (proposal.kind === "PLAN_CREATE") {
				return initialCreate?.pacePreference ?? "balanced";
			}
			if (initialAdjust?.pacePreference) {
				return initialAdjust.pacePreference;
			}
			if (parsedSnapshot?.kind === "PLAN_ADJUST" && parsedSnapshot.before) {
				return parsedSnapshot.before.pacePreference;
			}
			return "balanced";
		},
	);

	const [acknowledgedStale, setAcknowledgedStale] = useState(false);
	const [acknowledgedReopen, setAcknowledgedReopen] = useState(false);
	const [staleDetail, setStaleDetail] = useState<ProposalStaleData | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);

	const confirmMutation = useConfirmProposal();
	const dismissMutation = useDismissProposal();
	const recomputeMutation = useRecomputeProposal();

	const isActive =
		proposal.status === "PENDING" || proposal.status === "STALE";
	const requiredPermission =
		proposal.kind === "PLAN_ADJUST" ? "plan.adjust" : "plan.create";
	const hasWritePermission = can(requiredPermission);
	const isReopenAdjust =
		parsedSnapshot?.kind === "PLAN_ADJUST" && parsedSnapshot.reopen;

	const baselinePayload = useMemo<Record<string, unknown>>(() => {
		if (proposal.kind === "PLAN_CREATE") {
			return {
				name: initialCreate?.name ?? "",
				targetAmount: initialCreate?.targetAmount ?? "",
				allocatedAmount: initialCreate?.allocatedAmount ?? "0",
				expectUseDate: formatDateInput(initialCreate?.expectUseDate),
				prepLeadDays: Number(initialCreate?.prepLeadDays ?? 3),
				pacePreference: initialCreate?.pacePreference ?? "balanced",
			};
		}
		const baseTarget =
			initialAdjust?.newTargetAmount ??
			(parsedSnapshot?.kind === "PLAN_ADJUST"
				? (parsedSnapshot.before?.targetAmount ?? "")
				: "");
		const baseAlloc =
			initialAdjust?.newAllocAmount ??
			(parsedSnapshot?.kind === "PLAN_ADJUST"
				? (parsedSnapshot.before?.allocAmount ?? "0")
				: "0");
		const baseLead =
			initialAdjust?.prepLeadDays ??
			(parsedSnapshot?.kind === "PLAN_ADJUST"
				? (parsedSnapshot.before?.prepLeadDays ?? 3)
				: 3);
		const basePace =
			initialAdjust?.pacePreference ??
			(parsedSnapshot?.kind === "PLAN_ADJUST"
				? (parsedSnapshot.before?.pacePreference ?? "balanced")
				: "balanced");
		return {
			newTargetAmount: baseTarget,
			...(isReopenAdjust
				? {}
				: {
						newAllocAmount: baseAlloc,
						prepLeadDays: baseLead,
						pacePreference: basePace,
					}),
		};
	}, [
		proposal.kind,
		initialCreate,
		initialAdjust,
		parsedSnapshot,
		isReopenAdjust,
	]);

	const draftPayload = useMemo<Record<string, unknown> | null>(() => {
		if (!isActive || !hasWritePermission) return null;
		const parsedLead = Number.parseInt(prepLeadDays, 10);
		const safeLead = Number.isInteger(parsedLead) ? parsedLead : 3;
		if (proposal.kind === "PLAN_CREATE") {
			return {
				name: planName.trim(),
				targetAmount: targetAmount.trim(),
				allocatedAmount: allocatedAmount.trim() || "0",
				expectUseDate: expectUseDate.trim(),
				prepLeadDays: safeLead,
				pacePreference,
			};
		}
		return {
			newTargetAmount: targetAmount.trim(),
			...(isReopenAdjust
				? {}
				: {
						newAllocAmount: allocatedAmount.trim() || "0",
						prepLeadDays: safeLead,
						pacePreference,
					}),
		};
	}, [
		isActive,
		hasWritePermission,
		proposal.kind,
		planName,
		targetAmount,
		allocatedAmount,
		expectUseDate,
		prepLeadDays,
		pacePreference,
		isReopenAdjust,
	]);

	const hasEdits = useMemo(
		() =>
			draftPayload !== null &&
			JSON.stringify(draftPayload) !== JSON.stringify(baselinePayload),
		[draftPayload, baselinePayload],
	);

	const { previewResult, isPreviewing, previewError } =
		useDebouncedProposalPreview({
			proposalId: proposal.id,
			enabled: isActive && hasWritePermission,
			baselinePayload,
			draftPayload,
		});

	// 将微调预览结果（或 409 STALE 返回的 refreshedPreview）合入统一展示视图
	const activeSnapshot = useMemo(() => {
		if (staleDetail?.refreshedPreview) {
			const refreshed = parsePlanPreviewSnapshot(
				proposal.kind,
				staleDetail.refreshedPreview,
			);
			if (refreshed) return refreshed;
		}
		if (previewResult?.previewSnapshot) {
			const edited = parsePlanPreviewSnapshot(
				proposal.kind,
				previewResult.previewSnapshot,
			);
			if (edited) return edited;
		}
		return parsedSnapshot;
	}, [
		staleDetail,
		previewResult,
		parsedSnapshot,
		proposal.kind,
	]);

	const effectiveDiffs: ProposalPreviewDiffItem[] = useMemo(() => {
		if (staleDetail?.diff && staleDetail.diff.length > 0) {
			return staleDetail.diff;
		}
		if (previewResult?.previewDiff && previewResult.previewDiff.length > 0) {
			return previewResult.previewDiff;
		}
		return [];
	}, [staleDetail, previewResult]);

	const needsStaleAck = proposal.status === "STALE" || staleDetail !== null;
	const canSubmitConfirm =
		isActive &&
		hasWritePermission &&
		!isPreviewing &&
		!confirmMutation.isPending &&
		(!needsStaleAck || acknowledgedStale) &&
		(!isReopenAdjust || acknowledgedReopen);

	const handleConfirm = async () => {
		setActionError(null);
		try {
			await confirmMutation.mutateAsync({
				proposalId: proposal.id,
				...(hasEdits && draftPayload ? { inputPayload: draftPayload } : {}),
				...(needsStaleAck ? { acknowledgedStale } : {}),
				...(isReopenAdjust ? { acknowledgedReopen } : {}),
			});
			setStaleDetail(null);
		} catch (error: unknown) {
			const stale = extractProposalStaleData(error);
			if (stale) {
				setStaleDetail(stale);
				setAcknowledgedStale(false);
				setActionError(
					error instanceof ApiError && error.message
						? error.message
						: "账本数字刚刚更新，请核对最新试算后勾选确认。",
				);
				return;
			}
			setActionError(
				error instanceof ApiError && error.message
					? error.message
					: "确认写入失败（你的账本没有任何变化）",
			);
		}
	};

	const handleRecompute = async () => {
		setActionError(null);
		try {
			const result = await recomputeMutation.mutateAsync(proposal.id);
			setStaleDetail(null);
			setAcknowledgedStale(false);
			if (result.proposal.id !== proposal.id) {
				onSelectProposal?.(result.proposal.id);
			}
		} catch (error: unknown) {
			const limitData = extractProposalLimitData(error);
			if (limitData) {
				onLimitExceeded?.(limitData.limit, limitData.activeCount);
				return;
			}
			setActionError(
				error instanceof ApiError && error.message
					? error.message
					: "重新试算失败（你的账本没有任何变化）",
			);
		}
	};

	const handleDismiss = async () => {
		setActionError(null);
		try {
			await dismissMutation.mutateAsync(proposal.id);
		} catch (error: unknown) {
			setActionError(
				error instanceof ApiError && error.message
					? error.message
					: "收起预演单失败",
			);
		}
	};

	// 已入账终态：实线左绿边回执卡
	if (proposal.status === "CONFIRMED") {
		const committedTitle =
			activeSnapshot?.kind === "PLAN_CREATE"
				? activeSnapshot.name || `${activeSnapshot.targetCurrency} 换汇计划`
				: activeSnapshot?.kind === "PLAN_ADJUST"
					? activeSnapshot.planName || `${activeSnapshot.targetCurrency} 换汇计划`
					: "换汇计划";
		const committedAmount =
			activeSnapshot?.kind === "PLAN_CREATE"
				? `${activeSnapshot.targetAmount} ${activeSnapshot.targetCurrency}`
				: activeSnapshot?.kind === "PLAN_ADJUST" && activeSnapshot.after
					? `${activeSnapshot.after.targetAmount} ${activeSnapshot.targetCurrency}`
					: "";

		return (
			<div
				data-testid="proposal-card-confirmed"
				className="rounded-2xl border border-fact border-l-fact bg-surface-fact p-5 shadow-xs"
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="text-xs font-medium text-commit">
						已记入账本 · 正式生效
					</span>
					<span className="inline-flex items-center gap-1 rounded-full border border-commit bg-commit-subtle px-2.5 py-0.5 text-[11px] font-medium text-commit">
						<CheckCircle2 className="size-3" aria-hidden="true" />
						已记好
					</span>
				</div>
				<h3 className="mt-2 font-serif text-lg font-medium text-ink-900">
					{committedTitle}
					{committedAmount ? (
						<span className="ml-2 font-sans text-base font-semibold tabular-nums">
							{committedAmount}
						</span>
					) : null}
				</h3>
				<p className="mt-2 text-xs leading-relaxed text-ink-600">
					本笔记录已原子写入正式账本，随时可在计划详情与更正流水中复核。
				</p>
				<div className="mt-4 flex flex-wrap items-center gap-2">
					{proposal.committedTargetId ? (
						<Link
							href={`/plans/${proposal.committedTargetId}`}
							data-testid="proposal-confirmed-plan-link"
							className="inline-flex items-center gap-1.5 rounded-lg bg-ink-900 px-3.5 py-2 text-xs font-medium text-white hover:bg-ink-900/90"
						>
							<span>回到账本看这笔计划</span>
							<ArrowUpRight className="size-3.5" aria-hidden="true" />
						</Link>
					) : null}
					<Link
						href="/plans"
						className="rounded-lg border border-fact bg-surface-fact px-3 py-2 text-xs font-medium text-ink-700 hover:bg-neutral-note"
					>
						查看全部计划
					</Link>
				</div>
			</div>
		);
	}

	// 过期 / 历史旧版 / 自动作废 / 已收起：清晰展示“账本没有任何变化”
	if (!isActive) {
		const isRecomputable =
			proposal.status === "EXPIRED" || proposal.status === "LEGACY";
		const statusTitle =
			proposal.status === "EXPIRED"
				? "预演单已过期"
				: proposal.status === "LEGACY"
					? "历史只读试算"
					: proposal.status === "INVALIDATED"
						? "已自动作废"
						: "已收起不记";
		const statusDesc =
			proposal.status === "EXPIRED"
				? "预演单已超出 24 小时有效期，但你的账本没有任何变化，可按最新数据重新试算。"
				: proposal.status === "LEGACY"
					? "该记录来自系统升级前，未绑定正式入账状态；请基于当前最新余额重新试算，避免重复建账。"
					: proposal.status === "INVALIDATED"
						? proposal.invalidReason ||
							"目标计划状态已变更，本预演单已自动收起；你的账本没有任何额外变动。"
						: "你已收起该预演单，正式账本没有任何改动。";

		return (
			<div
				data-testid={`proposal-card-${proposal.status.toLowerCase()}`}
				className="rounded-2xl border border-neutral-note bg-neutral-note p-5"
			>
				<div className="flex items-center justify-between gap-2">
					<span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-700">
						<Clock className="size-3.5" aria-hidden="true" />
						{statusTitle}
					</span>
					<span className="rounded-full border border-fact bg-surface-fact px-2 py-0.5 text-[11px] text-ink-500">
						账本无变化
					</span>
				</div>
				<p className="mt-2.5 text-sm leading-relaxed text-ink-700">
					{statusDesc}
				</p>
				{actionError ? (
					<p
						role="alert"
						className="mt-3 rounded-lg border border-danger bg-danger px-3 py-2 text-xs text-danger"
					>
						{actionError}
					</p>
				) : null}
				{isRecomputable && hasWritePermission ? (
					<div className="mt-4">
						<Button
							type="button"
							size="sm"
							data-testid="proposal-recompute-button"
							disabled={recomputeMutation.isPending}
							onClick={() => void handleRecompute()}
							className="bg-ink-900 text-xs text-white hover:bg-ink-900/90"
						>
							<RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
							{recomputeMutation.isPending
								? "正在重新试算…"
								: "按最新余额重新试算"}
						</Button>
					</div>
				) : null}
			</div>
		);
	}

	const headerTitle =
		activeSnapshot?.kind === "PLAN_CREATE"
			? activeSnapshot.name || `${activeSnapshot.targetCurrency} 换汇计划`
			: activeSnapshot?.kind === "PLAN_ADJUST"
				? activeSnapshot.planName || `${activeSnapshot.targetCurrency} 计划调整`
				: "换汇预演单";

	const ctaAmountText =
		activeSnapshot?.kind === "PLAN_CREATE"
			? `${activeSnapshot.targetAmount} ${activeSnapshot.targetCurrency}`
			: activeSnapshot?.kind === "PLAN_ADJUST" && activeSnapshot.after
				? `${activeSnapshot.after.targetAmount} ${activeSnapshot.targetCurrency}`
				: "";

	const createInstallments =
		activeSnapshot?.kind === "PLAN_CREATE" ? activeSnapshot.installments : [];
	const adjustSchedule =
		activeSnapshot?.kind === "PLAN_ADJUST" ? activeSnapshot.newSchedule : [];

	const formSwitchHref =
		proposal.kind === "PLAN_ADJUST" && activeSnapshot?.kind === "PLAN_ADJUST"
			? `/plans/${activeSnapshot.planId}`
			: "/plans/new";

	return (
		<div
			data-testid="proposal-card-active"
			className="overflow-hidden rounded-2xl border-proposal bg-surface-paper shadow-xs"
		>
			{/* 斜纹手账条：明确区分“未写入账本” */}
			<div className="border-b border-fact bg-proposal-hatch px-5 py-2.5">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-700">
						<FileCheck2 className="size-3.5 shrink-0" aria-hidden="true" />
						{needsStaleAck
							? "账本刚有更新 · 请核对最新数字"
							: "预演备款单 · 尚未记入账本"}
					</span>
					<span
						data-testid="proposal-status-pill"
						className={cn(
							"rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
							needsStaleAck
								? "border-caution bg-caution text-caution"
								: "border-fact bg-surface-fact text-ink-700",
						)}
					>
						{needsStaleAck ? "需核对更新" : "○ 待你确认"}
					</span>
				</div>
			</div>

			<div className="space-y-4 p-5">
				<div>
					<h3 className="font-serif text-lg font-medium text-ink-900">
						{headerTitle}
						{ctaAmountText ? (
							<span className="ml-2 font-sans text-base font-semibold tabular-nums">
								{ctaAmountText}
							</span>
						) : null}
					</h3>
					<p className="mt-1 text-xs text-ink-500">
						{isTeamWorkspace
							? `当前协作组织：${organizationName ?? "当前工作台"} · 确认后记入正式账本并留存审计记录`
							: "你可以直接调整下方数字重算分批排期，点击确认前不会改动账本。"}
					</p>
				</div>

				{/* STALE 或原位微调差异对照表 */}
				{effectiveDiffs.length > 0 ? (
					<div
						data-testid="proposal-diff-panel"
						className="rounded-xl border border-caution bg-caution p-3.5 text-xs text-caution"
					>
						<div className="flex items-center gap-1.5 font-semibold">
							<AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
							<span>
								{needsStaleAck
									? "期间账本发生变化，试算结果已刷新如下："
									: "参数调整后试算对比："}
							</span>
						</div>
						<ul className="mt-2 space-y-1.5 tabular-nums">
							{effectiveDiffs.map((item) => (
								<li
									key={item.field}
									className="flex flex-wrap items-center justify-between gap-2 border-t border-caution pt-1.5 first:border-t-0 first:pt-0"
								>
									<span className="font-medium">{item.label}</span>
									<span>
										<span className="line-through opacity-70">
											{item.before}
										</span>
										<span className="mx-1.5">→</span>
										<span className="font-semibold">{item.after}</span>
									</span>
								</li>
							))}
						</ul>
					</div>
				) : null}

				{/* 存折四格核心指标 */}
				{activeSnapshot?.kind === "PLAN_CREATE" ? (
					<dl className="grid grid-cols-2 gap-2.5 rounded-xl border border-fact bg-surface-fact p-3 text-xs tabular-nums">
						<div>
							<dt className="text-ink-500">目标金额</dt>
							<dd className="mt-0.5 font-semibold text-ink-900">
								{activeSnapshot.targetAmount} {activeSnapshot.targetCurrency}
							</dd>
						</div>
						<div>
							<dt className="text-ink-500">计入已有外币</dt>
							<dd className="mt-0.5 font-semibold text-ink-900">
								{activeSnapshot.allocatedAmount}{" "}
								{activeSnapshot.targetCurrency}
							</dd>
						</div>
						<div>
							<dt className="text-ink-500">可分配上限</dt>
							<dd className="mt-0.5 font-semibold text-ink-900">
								{activeSnapshot.maxAllocatable ?? "--"}{" "}
								{activeSnapshot.targetCurrency}
							</dd>
						</div>
						<div>
							<dt className="text-ink-500">最晚准备日</dt>
							<dd className="mt-0.5 font-semibold text-ink-900">
								{formatDateInput(activeSnapshot.latestPrepDate) || "--"}
							</dd>
						</div>
					</dl>
				) : null}

				{activeSnapshot?.kind === "PLAN_ADJUST" ? (
					<dl className="grid grid-cols-2 gap-2.5 rounded-xl border border-fact bg-surface-fact p-3 text-xs tabular-nums">
						<div>
							<dt className="text-ink-500">调整前 / 后目标</dt>
							<dd className="mt-0.5 font-semibold text-ink-900">
								{activeSnapshot.before?.targetAmount ?? "--"} →{" "}
								{activeSnapshot.after?.targetAmount ?? "--"}
							</dd>
						</div>
						<div>
							<dt className="text-ink-500">调整前 / 后分配</dt>
							<dd className="mt-0.5 font-semibold text-ink-900">
								{activeSnapshot.before?.allocAmount ?? "--"} →{" "}
								{activeSnapshot.after?.allocAmount ?? "--"}
							</dd>
						</div>
						<div>
							<dt className="text-ink-500">最新资金缺口</dt>
							<dd className="mt-0.5 font-semibold text-ink-900">
								{activeSnapshot.newGap} {activeSnapshot.targetCurrency}
							</dd>
						</div>
						<div>
							<dt className="text-ink-500">释放回未分配</dt>
							<dd className="mt-0.5 font-semibold text-ink-900">
								{activeSnapshot.releasedAmount} {activeSnapshot.targetCurrency}
							</dd>
						</div>
					</dl>
				) : null}

				{/* 批次明晰 */}
				{(createInstallments.length > 0 || adjustSchedule.length > 0) && (
					<div className="rounded-xl border border-fact bg-surface-fact p-3 text-xs">
						<div className="font-medium text-ink-900">
							分批备款排期（
							{proposal.kind === "PLAN_CREATE"
								? createInstallments.length
								: adjustSchedule.length}{" "}
							批）
						</div>
						<ul className="mt-2 space-y-1.5 tabular-nums">
							{(proposal.kind === "PLAN_CREATE"
								? createInstallments
								: adjustSchedule
							).map((item) => (
								<li
									key={item.seq}
									className="flex items-center justify-between border-l-fact pl-2.5 text-ink-700"
								>
									<span>
										第 {item.seq} 批 · {formatDateInput(item.scheduledAt)}
									</span>
									<span className="font-semibold text-ink-900">
										{item.amount} {activeSnapshot?.targetCurrency ?? ""}
									</span>
								</li>
							))}
						</ul>
					</div>
				)}

				{/* 原位微调参数区（仅调用后端 /preview，不耗 LLM） */}
				{hasWritePermission ? (
					<div className="space-y-3 rounded-xl border border-fact bg-surface-fact p-3.5">
						<div className="flex items-center justify-between">
							<span className="text-xs font-semibold text-ink-900">
								原位微调参数
							</span>
							{isPreviewing ? (
								<span
									data-testid="proposal-preview-loading"
									className="text-[11px] text-ink-500"
								>
									正在重算…
								</span>
							) : null}
						</div>

						{proposal.kind === "PLAN_CREATE" ? (
							<label className="block space-y-1 text-xs">
								<span className="text-ink-600">计划名称</span>
								<Input
									data-testid="proposal-input-name"
									value={planName}
									onChange={(e) => setPlanName(e.target.value)}
									placeholder="例如：Q3 美元备款"
									className="h-8 text-xs"
								/>
							</label>
						) : null}

						<div className="grid grid-cols-2 gap-2.5">
							<label className="block space-y-1 text-xs">
								<span className="text-ink-600">目标金额</span>
								<Input
									data-testid="proposal-input-target-amount"
									value={targetAmount}
									onChange={(e) => setTargetAmount(e.target.value)}
									className="h-8 text-xs tabular-nums"
								/>
							</label>
							<label className="block space-y-1 text-xs">
								<span className="text-ink-600">分配已有外币</span>
								<Input
									data-testid="proposal-input-allocated-amount"
									value={allocatedAmount}
									disabled={isReopenAdjust}
									onChange={(e) => setAllocatedAmount(e.target.value)}
									className="h-8 text-xs tabular-nums"
								/>
							</label>
							{proposal.kind === "PLAN_CREATE" ? (
								<label className="block space-y-1 text-xs">
									<span className="text-ink-600">用途日期</span>
									<Input
										type="date"
										data-testid="proposal-input-expect-date"
										value={expectUseDate}
										onChange={(e) => setExpectUseDate(e.target.value)}
										className="h-8 text-xs tabular-nums"
									/>
								</label>
							) : null}
							<label className="block space-y-1 text-xs">
								<span className="text-ink-600">提前缓冲天数</span>
								<Input
									type="number"
									min={1}
									max={30}
									data-testid="proposal-input-prep-days"
									value={prepLeadDays}
									disabled={isReopenAdjust}
									onChange={(e) => setPrepLeadDays(e.target.value)}
									className="h-8 text-xs tabular-nums"
								/>
							</label>
						</div>

						<div className="space-y-1 text-xs">
							<span className="text-ink-600">资金准备节奏</span>
							<div className="grid grid-cols-3 gap-1.5">
								{PACE_OPTIONS.map((option) => (
									<button
										key={option.value}
										type="button"
										disabled={isReopenAdjust}
										onClick={() => setPacePreference(option.value)}
										className={cn(
											"rounded-lg border px-2 py-1.5 text-[11px] font-medium transition-colors",
											pacePreference === option.value
												? "border-ink-900 bg-ink-900 text-white"
												: "border-fact bg-surface-fact text-ink-600 hover:text-ink-900",
											isReopenAdjust && "cursor-not-allowed opacity-50",
										)}
									>
										{option.label.split("（")[0]}
									</button>
								))}
							</div>
						</div>

						{previewError ? (
							<p
								role="alert"
								data-testid="proposal-preview-error"
								className="rounded-lg border border-danger bg-danger px-2.5 py-1.5 text-[11px] text-danger"
							>
								{previewError}
							</p>
						) : null}
					</div>
				) : null}

				{/* 后果先行清单 */}
				<div className="rounded-xl border border-neutral-note bg-neutral-note p-3 text-xs text-ink-700">
					<p className="font-medium text-ink-900">确认记入账本后会更新：</p>
					<ol className="mt-1.5 list-inside list-decimal space-y-1 text-[11px] leading-relaxed text-ink-600">
						<li>
							{proposal.kind === "PLAN_CREATE"
								? "生成正式换汇计划与分批备款时间表；"
								: "更新目标计划参数并按最新缺口重算分批排期；"}
						</li>
						<li>锁定所填写的已有外币分配额度（可分配余额同步更新）；</li>
						<li>随时可在计划详情或交易流水中发起「更正」或取消释放。</li>
					</ol>
				</div>

				{/* STALE 与 REOPEN 强制勾选门槛 */}
				{needsStaleAck && hasWritePermission ? (
					<label className="flex cursor-pointer items-start gap-2 rounded-xl border border-caution bg-caution p-3 text-xs text-caution">
						<input
							type="checkbox"
							data-testid="proposal-stale-ack-checkbox"
							checked={acknowledgedStale}
							onChange={(e) => setAcknowledgedStale(e.target.checked)}
							className="mt-0.5 size-4 rounded border-caution"
						/>
						<span>我已核对最新数字，同意按刷新后的试算结果写入正式账本</span>
					</label>
				) : null}

				{isReopenAdjust && hasWritePermission ? (
					<label className="flex cursor-pointer items-start gap-2 rounded-xl border border-caution bg-caution p-3 text-xs text-caution">
						<input
							type="checkbox"
							data-testid="proposal-reopen-ack-checkbox"
							checked={acknowledgedReopen}
							onChange={(e) => setAcknowledgedReopen(e.target.checked)}
							className="mt-0.5 size-4 rounded border-caution"
						/>
						<span>确认重新开启已完成计划并更新目标金额</span>
					</label>
				) : null}

				{actionError ? (
					<p
						role="alert"
						data-testid="proposal-action-error"
						className="rounded-lg border border-danger bg-danger px-3 py-2 text-xs text-danger"
					>
						{actionError}
					</p>
				) : null}

				{/* 底部操作区：唯一绿钮 bg-commit 仅用于真实写入账本 */}
				{hasWritePermission ? (
					<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
						<div className="flex flex-wrap items-center gap-2">
							<Button
								type="button"
								data-testid="proposal-confirm-button"
								disabled={!canSubmitConfirm}
								onClick={() => void handleConfirm()}
								className="bg-commit text-xs font-medium text-white hover:bg-commit-hover disabled:opacity-50"
							>
								{confirmMutation.isPending
									? "正在写入账本…"
									: needsStaleAck
										? "仍按最新数字记入账本"
										: `确认记入账本${ctaAmountText ? ` · ${ctaAmountText}` : ""}`}
							</Button>
							<Button
								type="button"
								variant="outline"
								data-testid="proposal-dismiss-button"
								disabled={dismissMutation.isPending}
								onClick={() => void handleDismiss()}
								className="border-fact bg-surface-fact text-xs text-ink-700"
							>
								{dismissMutation.isPending ? "收起中…" : "收起不记"}
							</Button>
						</div>
						<Link
							href={formSwitchHref}
							className="text-[11px] text-ink-500 underline-offset-4 hover:text-ink-900 hover:underline"
						>
							去常规表单填写
						</Link>
					</div>
				) : (
					<PermissionHint testId="proposal-readonly-hint">
						{isTeamWorkspace
							? "当前组织角色只可查看试算预演单，无权直接写入正式计划；请联系管理员或财务操作。"
							: "当前账号暂无写入该计划的权限，仅可查看试算结果。"}
					</PermissionHint>
				)}
			</div>
		</div>
	);
}
