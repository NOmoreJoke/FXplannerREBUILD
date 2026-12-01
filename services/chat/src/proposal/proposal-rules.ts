import { Prisma } from "@prisma/client";
import type { Permission } from "../authorization/authorization.types";

/**
 * 知禾 Agent 提案纯函数规则（Stage 1 W41；技术方案 §2 / agent-设计规格 §5）。
 *
 * 零 IO：状态枚举、权限映射、supersedeKey 生成、过期判定与前后快照语义差分全部
 * 由此文件提供单一真源，供 ProposalService 与属性测试共用。
 */

export const PROPOSAL_KINDS = [
	"PLAN_CREATE",
	"PLAN_ADJUST",
	"TX_BUY",
	"USAGE_RECORD",
	"CORRECTION_APPLY",
] as const;

export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export const STAGE1_IMPLEMENTED_PROPOSAL_KINDS = [
	"PLAN_CREATE",
	"PLAN_ADJUST",
] as const;

export type Stage1ProposalKind =
	(typeof STAGE1_IMPLEMENTED_PROPOSAL_KINDS)[number];

export const PROPOSAL_STATUSES = [
	"PENDING",
	"STALE",
	"CONFIRMED",
	"DISMISSED",
	"EXPIRED",
	"SUPERSEDED",
	"INVALIDATED",
	"LEGACY",
] as const;

export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const ACTIVE_PROPOSAL_STATUSES = ["PENDING", "STALE"] as const;

export const TERMINAL_PROPOSAL_STATUSES = [
	"CONFIRMED",
	"DISMISSED",
	"EXPIRED",
	"SUPERSEDED",
	"INVALIDATED",
	"LEGACY",
] as const;

export type ProposalStaleReason =
	| "LEDGER_DRIFT"
	| "TARGET_CHANGED"
	| "QUOTE_EXPIRED";

export interface ProposalPreviewDiffItem {
	field: string;
	label: string;
	before: string;
	after: string;
}

export interface ProposalFieldDiffItem {
	before: unknown;
	after: unknown;
}

const ACTIVE_STATUS_SET = new Set<string>(ACTIVE_PROPOSAL_STATUSES);
const TERMINAL_STATUS_SET = new Set<string>(TERMINAL_PROPOSAL_STATUSES);
const STAGE1_KIND_SET = new Set<string>(STAGE1_IMPLEMENTED_PROPOSAL_KINDS);

export function isProposalKind(value: string): value is ProposalKind {
	return (PROPOSAL_KINDS as readonly string[]).includes(value);
}

export function isStage1ProposalKind(
	value: string,
): value is Stage1ProposalKind {
	return STAGE1_KIND_SET.has(value);
}

export function isActiveProposalStatus(status: string): boolean {
	return ACTIVE_STATUS_SET.has(status);
}

export function isTerminalProposalStatus(status: string): boolean {
	return TERMINAL_STATUS_SET.has(status);
}

/** 各提案类型所需的写权限点（Stage 1 起即完整定义 5 类，fail-closed） */
export function requiredPermissionForKind(kind: ProposalKind): Permission {
	switch (kind) {
		case "PLAN_CREATE":
			return "plan.create";
		case "PLAN_ADJUST":
			return "plan.adjust";
		case "TX_BUY":
			return "transaction.create";
		case "USAGE_RECORD":
			return "usage.create";
		case "CORRECTION_APPLY":
			return "correction.apply";
	}
}

/**
 * 构建同会话连续微调的幂等替代键（supersedeKey）：
 * - 有绑定具体目标（如 PLAN_ADJUST 的 planId）：conv:<convId>:<kind>:<targetId>
 * - 无绑定目标（如 PLAN_CREATE）：conv:<convId>:<kind>
 * - 非会话直接构建：null
 */
export function buildSupersedeKey(
	conversationId: string | null | undefined,
	kind: ProposalKind,
	targetId?: string | null,
): string | null {
	const conv = conversationId?.trim();
	if (!conv) return null;
	const target = targetId?.trim();
	if (kind === "PLAN_ADJUST" && target) {
		return `conv:${conv}:${kind}:${target}`;
	}
	return `conv:${conv}:${kind}`;
}

/**
 * 提案时效判定（技术方案 §2.1）：
 * - 容器 24h 有效期：now >= expiresAt 视为过期；
 * - 报价 5 分钟有效期（TX_BUY 等携带 quoteAt 时）：now - quoteAt >= quoteTtlMs 视为过期；
 * - 只有处于 PENDING / STALE 活跃态才适用过期推进。
 */
export function evaluateProposalExpiry(
	input: { status: string; expiresAt: Date; quoteAt: Date | null },
	now: Date,
	quoteTtlMs: number,
): { containerExpired: boolean; quoteExpired: boolean; isExpired: boolean } {
	if (!isActiveProposalStatus(input.status)) {
		return { containerExpired: false, quoteExpired: false, isExpired: false };
	}
	const nowMs = now.getTime();
	const containerExpired = nowMs >= input.expiresAt.getTime();
	const quoteExpired =
		input.quoteAt !== null && nowMs - input.quoteAt.getTime() >= quoteTtlMs;
	return {
		containerExpired,
		quoteExpired,
		isExpired: containerExpired || quoteExpired,
	};
}

/** 将 JSON baseRevisions 规范化为 { [currencyCode]: decimalString } */
export function normalizeRevisionsMap(raw: unknown): Record<string, string> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return {};
	}
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		const ccy = key.trim().toUpperCase();
		if (!ccy) continue;
		if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
			result[ccy] = String(value);
		}
	}
	return result;
}

/** 比较两个 baseRevisions 映射是否完全一致（缺失币种默认视为 "0"） */
export function areRevisionsEqual(
	a: Record<string, string>,
	b: Record<string, string>,
): boolean {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const key of keys) {
		if ((a[key] ?? "0") !== (b[key] ?? "0")) {
			return false;
		}
	}
	return true;
}

function normalizeComparableValue(field: string, value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") {
		return Number.isFinite(value) ? String(value) : "";
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return "";
		if (
			field === "targetAmount" ||
			field === "allocatedAmount" ||
			field === "newTargetAmount" ||
			field === "newAllocAmount"
		) {
			try {
				const dec = new Prisma.Decimal(trimmed);
				if (dec.isFinite()) return dec.toFixed(4);
			} catch {
				// fallback raw trimmed string
			}
		}
		if (field === "expectUseDate" || field === "startDate") {
			if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
				return `${trimmed}T00:00:00.000Z`;
			}
			const parsed = new Date(trimmed);
			if (!Number.isNaN(parsed.getTime())) {
				return new Date(
					Date.UTC(
						parsed.getUTCFullYear(),
						parsed.getUTCMonth(),
						parsed.getUTCDate(),
					),
				).toISOString();
			}
		}
		return trimmed;
	}
	return JSON.stringify(value);
}

const EDITABLE_INPUT_FIELDS = [
	"name",
	"targetCurrency",
	"targetAmount",
	"expectUseDate",
	"prepLeadDays",
	"pacePreference",
	"startDate",
	"allocatedAmount",
	"newTargetAmount",
	"newAllocAmount",
	"confirmReopen",
] as const;

/** 计算用户原位微调前后 inputPayload 字段差异 */
export function computeFieldDiff(
	original: Record<string, unknown>,
	edited: Record<string, unknown>,
): Record<string, ProposalFieldDiffItem> {
	const diff: Record<string, ProposalFieldDiffItem> = {};
	for (const field of EDITABLE_INPUT_FIELDS) {
		const beforeNorm = normalizeComparableValue(field, original[field]);
		const afterNorm = normalizeComparableValue(field, edited[field]);
		if (beforeNorm !== afterNorm) {
			diff[field] = {
				before: original[field] ?? null,
				after: edited[field] ?? null,
			};
		}
	}
	return diff;
}

function canonicalScheduleDigest(raw: unknown): string {
	if (!Array.isArray(raw)) return "[]";
	const normalized = raw.map((item) => {
		const rec = asRecord(item);
		return {
			seq: Number(rec.seq ?? 0),
			scheduledAt: String(rec.scheduledAt ?? ""),
			amount: String(rec.amount ?? ""),
		};
	});
	return JSON.stringify(normalized);
}

function asRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return {};
	}
	return value as Record<string, unknown>;
}

function extractSnapshotMetricMap(
	snapshot: Record<string, unknown>,
): Array<{ field: string; label: string; value: string }> {
	const kind = typeof snapshot.kind === "string" ? snapshot.kind : "";
	if (kind === "PLAN_ADJUST") {
		const adjustPreview = asRecord(snapshot.adjustPreview);
		const before = asRecord(adjustPreview.before);
		const after = asRecord(adjustPreview.after);
		const impact = asRecord(adjustPreview.impact);
		const caps = asRecord(adjustPreview.caps);
		const schedule = Array.isArray(impact.newSchedule)
			? impact.newSchedule
			: [];
		return [
			{
				field: "after.targetAmount",
				label: "调整后目标金额",
				value: String(after.targetAmount ?? ""),
			},
			{
				field: "after.allocAmount",
				label: "调整后分配总额",
				value: String(after.allocAmount ?? ""),
			},
			{
				field: "before.allocAmount",
				label: "当前计划已分配",
				value: String(before.allocAmount ?? ""),
			},
			{
				field: "caps.limit",
				label: "可调整分配上限",
				value: String(caps.limit ?? ""),
			},
			{
				field: "caps.unallocatedBalance",
				label: "当前未分配余额",
				value: String(caps.unallocatedBalance ?? ""),
			},
			{
				field: "impact.releasedAmount",
				label: "本次释放分配",
				value: String(impact.releasedAmount ?? ""),
			},
			{
				field: "impact.newGap",
				label: "调整后资金缺口",
				value: String(impact.newGap ?? ""),
			},
			{
				field: "newLatestPrepDate",
				label: "新最晚准备日",
				value: String(adjustPreview.newLatestPrepDate ?? ""),
			},
			{
				field: "reopen",
				label: "是否触发重开",
				value: String(Boolean(adjustPreview.reopen)),
			},
			{
				field: "impact.newSchedule",
				label: "新排期批次",
				value: canonicalScheduleDigest(schedule),
			},
		];
	}

	const caps = asRecord(snapshot.caps);
	const installments = Array.isArray(snapshot.installments)
		? snapshot.installments
		: [];
	return [
		{
			field: "targetAmount",
			label: "目标金额",
			value: String(snapshot.targetAmount ?? ""),
		},
		{
			field: "allocatedAmount",
			label: "拟计入已有外币",
			value: String(snapshot.allocatedAmount ?? ""),
		},
		{
			field: "caps.allocatableBalance",
			label: "当前可分配余额",
			value: String(caps.allocatableBalance ?? ""),
		},
		{
			field: "caps.maxAllocatable",
			label: "本次可分配上限",
			value: String(caps.maxAllocatable ?? ""),
		},
		{
			field: "latestPrepDate",
			label: "最晚准备日",
			value: String(snapshot.latestPrepDate ?? ""),
		},
		{
			field: "installments",
			label: "分批排期明细",
			value: canonicalScheduleDigest(installments),
		},
	];
}

/**
 * 比较两份 previewSnapshot 的语义关键输出（用于确认时 STALE 判定与前端旧/新对照）：
 * 若结果为空数组，说明账本虽有其他变更但未影响本次试算结果，可无感刷新 baseRevisions 放行。
 */
export function computePreviewDiff(
	beforeSnapshot: Record<string, unknown>,
	afterSnapshot: Record<string, unknown>,
): ProposalPreviewDiffItem[] {
	const beforeMetrics = extractSnapshotMetricMap(beforeSnapshot);
	const afterMetrics = extractSnapshotMetricMap(afterSnapshot);
	const afterMap = new Map(afterMetrics.map((item) => [item.field, item]));

	const diffs: ProposalPreviewDiffItem[] = [];
	for (const item of beforeMetrics) {
		const next = afterMap.get(item.field);
		const nextVal = next?.value ?? "";
		if (item.value !== nextVal) {
			diffs.push({
				field: item.field,
				label: item.label,
				before: item.value,
				after: nextVal,
			});
		}
	}
	return diffs;
}
