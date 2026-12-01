import { ApiError, apiClient } from "@/lib/api/client";
import type { components } from "@/lib/api/schema.gen";

/**
 * 知禾 Agent 预演单 API 封装与运行时结构解析（Stage 1 · W43）。
 *
 * 所有 REST 响应与错误载荷均以 OpenAPI schema.gen.ts 为唯一来源；
 * 由于 backend DTO 中 `inputPayload` / `previewSnapshot` 生成为宽 JSON 占位类型，
 * 本文件提供纯函数安全解析器，不在组件内散落类型断言。
 */

type Schemas = components["schemas"];

export type ProposalView = Schemas["ProposalViewDto"];
export type ProposalListData = Schemas["ProposalListDto"];
export type ProposalSummary = Schemas["ProposalSummaryDto"];
export type ProposalStatus = ProposalView["status"];
export type ProposalKind = ProposalView["kind"];
export type ProposalPreviewDiffItem = Schemas["ProposalPreviewDiffItemDto"];
export type ProposalPreviewEditResult = Schemas["ProposalPreviewEditResultDto"];
export type ProposalConfirmResult = Schemas["ProposalConfirmResultDto"];
export type BatchDismissResult = Schemas["BatchDismissResultDto"];
export type RecomputeProposalResult = Schemas["RecomputeProposalResultDto"];
export type ProposalStaleData = Schemas["ProposalStaleDataDto"];
export type ProposalLimitData = Schemas["ProposalLimitDataDto"];
export type PlanPacePreference = Schemas["PlanAdjustSnapshotDto"]["pacePreference"];

export interface ParsedPlanCreateInput {
	name: string | null;
	targetCurrency: string;
	targetAmount: string;
	allocatedAmount: string;
	expectUseDate: string;
	prepLeadDays: number;
	pacePreference: PlanPacePreference;
	startDate: string | null;
}

export interface ParsedPlanAdjustInput {
	planId: string;
	newTargetAmount?: string;
	newAllocAmount?: string;
	pacePreference?: PlanPacePreference;
	prepLeadDays?: number;
	startDate?: string | null;
	expectedUpdatedAt?: string;
	confirmReopen?: boolean;
}

export interface ParsedInstallment {
	seq: number;
	scheduledAt: string;
	amount: string;
	ratio?: number;
}

export interface ParsedPlanCreateSnapshot {
	kind: "PLAN_CREATE";
	name: string | null;
	targetCurrency: string;
	targetAmount: string;
	allocatedAmount: string;
	expectUseDate: string;
	prepLeadDays: number;
	pacePreference: PlanPacePreference;
	startDate: string | null;
	latestPrepDate: string | null;
	installments: ParsedInstallment[];
	allocatableBalance: string | null;
	maxAllocatable: string | null;
}

export interface ParsedPlanAdjustSnapshot {
	kind: "PLAN_ADJUST";
	planId: string;
	planName: string | null;
	targetCurrency: string;
	expectUseDate: string;
	planStatus: string | null;
	reopen: boolean;
	valid: boolean;
	newLatestPrepDate: string | null;
	releasedAmount: string;
	newGap: string;
	scheduleDropped: boolean;
	newSchedule: ParsedInstallment[];
	before: {
		targetAmount: string;
		allocAmount: string;
		usedAmount: string;
		remainingAllocation: string;
		gap: string;
		pacePreference: PlanPacePreference;
		prepLeadDays: number;
		planStartDate: string | null;
	} | null;
	after: {
		targetAmount: string;
		allocAmount: string;
		usedAmount: string;
		remainingAllocation: string;
		gap: string;
		pacePreference: PlanPacePreference;
		prepLeadDays: number;
		planStartDate: string | null;
	} | null;
	caps: {
		limit: string;
		unallocatedBalance: string;
		stillNeeded: string;
	} | null;
}

export type ParsedProposalSnapshot =
	| ParsedPlanCreateSnapshot
	| ParsedPlanAdjustSnapshot
	| null;

export const proposalsApi = {
	async summary(): Promise<ProposalSummary> {
		return apiClient<ProposalSummary>("/organizations/current/proposals/summary", {
			method: "GET",
		});
	},

	async list(params?: {
		status?: ProposalStatus;
		conversationId?: string;
		limit?: number;
	}): Promise<ProposalListData> {
		const search = new URLSearchParams();
		if (params?.status) search.set("status", params.status);
		if (params?.conversationId) {
			search.set("conversationId", params.conversationId);
		}
		if (params?.limit !== undefined) {
			search.set("limit", String(params.limit));
		}
		const qs = search.toString();
		return apiClient<ProposalListData>(
			`/organizations/current/proposals${qs ? `?${qs}` : ""}`,
			{ method: "GET" },
		);
	},

	async getById(id: string): Promise<ProposalView> {
		return apiClient<ProposalView>(
			`/organizations/current/proposals/${encodeURIComponent(id)}`,
			{ method: "GET" },
		);
	},

	async previewEdit(
		id: string,
		inputPayload: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<ProposalPreviewEditResult> {
		return apiClient<ProposalPreviewEditResult>(
			`/organizations/current/proposals/${encodeURIComponent(id)}/preview`,
			{
				method: "POST",
				body: JSON.stringify({ inputPayload }),
				signal,
			},
		);
	},

	async confirm(
		id: string,
		body: {
			inputPayload?: Record<string, unknown>;
			acknowledgedStale?: boolean;
			acknowledgedReopen?: boolean;
		} = {},
	): Promise<ProposalConfirmResult> {
		return apiClient<ProposalConfirmResult>(
			`/organizations/current/proposals/${encodeURIComponent(id)}/confirm`,
			{
				method: "POST",
				body: JSON.stringify(body),
			},
		);
	},

	async dismiss(id: string): Promise<ProposalView> {
		return apiClient<ProposalView>(
			`/organizations/current/proposals/${encodeURIComponent(id)}/dismiss`,
			{ method: "POST" },
		);
	},

	async batchDismiss(ids: string[]): Promise<BatchDismissResult> {
		return apiClient<BatchDismissResult>(
			"/organizations/current/proposals/batch-dismiss",
			{
				method: "POST",
				body: JSON.stringify({ ids }),
			},
		);
	},

	async recompute(id: string): Promise<RecomputeProposalResult> {
		return apiClient<RecomputeProposalResult>(
			`/organizations/current/proposals/${encodeURIComponent(id)}/recompute`,
			{ method: "POST" },
		);
	},
};

function asRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return {};
	}
	return value as Record<string, unknown>;
}

function readString(
	record: Record<string, unknown>,
	key: string,
	fallback = "",
): string {
	const val = record[key];
	if (typeof val === "string") return val;
	if (typeof val === "number") return String(val);
	return fallback;
}

function readOptionalString(
	record: Record<string, unknown>,
	key: string,
): string | undefined {
	const val = record[key];
	return typeof val === "string" && val.length > 0 ? val : undefined;
}

function readNullableString(
	record: Record<string, unknown>,
	key: string,
): string | null {
	const val = record[key];
	return typeof val === "string" && val.length > 0 ? val : null;
}

function readInt(
	record: Record<string, unknown>,
	key: string,
	fallback: number,
): number {
	const val = record[key];
	return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function readPacePreference(
	raw: unknown,
	fallback: PlanPacePreference = "balanced",
): PlanPacePreference {
	if (raw === "conservative" || raw === "balanced" || raw === "aggressive") {
		return raw;
	}
	return fallback;
}

function parseInstallments(raw: unknown): ParsedInstallment[] {
	if (!Array.isArray(raw)) return [];
	const items: ParsedInstallment[] = [];
	for (const entry of raw) {
		const rec = asRecord(entry);
		const seq = readInt(rec, "seq", items.length + 1);
		const scheduledAt = readString(rec, "scheduledAt");
		const amount = readString(rec, "amount");
		if (scheduledAt && amount) {
			items.push({
				seq,
				scheduledAt,
				amount,
				...(typeof rec.ratio === "number" ? { ratio: rec.ratio } : {}),
			});
		}
	}
	return items;
}

function parseAdjustStateSnapshot(
	raw: unknown,
): ParsedPlanAdjustSnapshot["before"] {
	const rec = asRecord(raw);
	const targetAmount = readOptionalString(rec, "targetAmount");
	if (!targetAmount) return null;
	return {
		targetAmount,
		allocAmount: readString(rec, "allocAmount", "0"),
		usedAmount: readString(rec, "usedAmount", "0"),
		remainingAllocation: readString(rec, "remainingAllocation", "0"),
		gap: readString(rec, "gap", "0"),
		pacePreference: readPacePreference(rec.pacePreference),
		prepLeadDays: readInt(rec, "prepLeadDays", 3),
		planStartDate: readNullableString(rec, "planStartDate"),
	};
}

export function parsePlanCreatePayload(raw: unknown): ParsedPlanCreateInput {
	const rec = asRecord(raw);
	return {
		name: readNullableString(rec, "name"),
		targetCurrency: readString(rec, "targetCurrency", "USD"),
		targetAmount: readString(rec, "targetAmount", "0"),
		allocatedAmount: readString(rec, "allocatedAmount", "0"),
		expectUseDate: readString(rec, "expectUseDate"),
		prepLeadDays: readInt(rec, "prepLeadDays", 3),
		pacePreference: readPacePreference(rec.pacePreference),
		startDate: readNullableString(rec, "startDate"),
	};
}

export function parsePlanAdjustPayload(raw: unknown): ParsedPlanAdjustInput {
	const rec = asRecord(raw);
	const paceRaw = rec.pacePreference;
	return {
		planId: readString(rec, "planId"),
		newTargetAmount: readOptionalString(rec, "newTargetAmount"),
		newAllocAmount: readOptionalString(rec, "newAllocAmount"),
		pacePreference:
			paceRaw === "conservative" ||
			paceRaw === "balanced" ||
			paceRaw === "aggressive"
				? paceRaw
				: undefined,
		prepLeadDays:
			typeof rec.prepLeadDays === "number" ? rec.prepLeadDays : undefined,
		startDate:
			rec.startDate === null
				? null
				: readOptionalString(rec, "startDate"),
		expectedUpdatedAt: readOptionalString(rec, "expectedUpdatedAt"),
		confirmReopen:
			typeof rec.confirmReopen === "boolean" ? rec.confirmReopen : undefined,
	};
}

export function parsePlanPreviewSnapshot(
	kind: ProposalKind,
	raw: unknown,
): ParsedProposalSnapshot {
	const rec = asRecord(raw);
	if (kind === "PLAN_CREATE") {
		const targetAmount = readOptionalString(rec, "targetAmount");
		if (!targetAmount) return null;
		const caps = asRecord(rec.caps);
		return {
			kind: "PLAN_CREATE",
			name: readNullableString(rec, "name"),
			targetCurrency: readString(rec, "targetCurrency", "USD"),
			targetAmount,
			allocatedAmount: readString(rec, "allocatedAmount", "0"),
			expectUseDate: readString(rec, "expectUseDate"),
			prepLeadDays: readInt(rec, "prepLeadDays", 3),
			pacePreference: readPacePreference(rec.pacePreference),
			startDate: readNullableString(rec, "startDate"),
			latestPrepDate: readNullableString(rec, "latestPrepDate"),
			installments: parseInstallments(rec.installments),
			allocatableBalance: readNullableString(caps, "allocatableBalance"),
			maxAllocatable: readNullableString(caps, "maxAllocatable"),
		};
	}
	if (kind === "PLAN_ADJUST") {
		const planId = readOptionalString(rec, "planId");
		if (!planId) return null;
		const adjustPreview = asRecord(rec.adjustPreview);
		const impact = asRecord(adjustPreview.impact);
		const capsRaw = asRecord(adjustPreview.caps);
		const capsLimit = readOptionalString(capsRaw, "limit");
		return {
			kind: "PLAN_ADJUST",
			planId,
			planName: readNullableString(rec, "planName"),
			targetCurrency: readString(rec, "targetCurrency", "USD"),
			expectUseDate: readString(rec, "expectUseDate"),
			planStatus: readNullableString(rec, "planStatus"),
			reopen: adjustPreview.reopen === true,
			valid: adjustPreview.valid !== false,
			newLatestPrepDate: readNullableString(adjustPreview, "newLatestPrepDate"),
			releasedAmount: readString(impact, "releasedAmount", "0"),
			newGap: readString(impact, "newGap", "0"),
			scheduleDropped: impact.scheduleDropped === true,
			newSchedule: parseInstallments(impact.newSchedule),
			before: parseAdjustStateSnapshot(adjustPreview.before),
			after: parseAdjustStateSnapshot(adjustPreview.after),
			caps: capsLimit
				? {
						limit: capsLimit,
						unallocatedBalance: readString(capsRaw, "unallocatedBalance", "0"),
						stillNeeded: readString(capsRaw, "stillNeeded", "0"),
					}
				: null,
		};
	}
	return null;
}

export function extractProposalStaleData(
	error: unknown,
): ProposalStaleData | null {
	if (
		!(error instanceof ApiError) ||
		error.status !== 409 ||
		error.code !== "PROPOSAL_STALE"
	) {
		return null;
	}
	const data = asRecord(asRecord(error.body).data);
	const reason = data.reason;
	if (
		reason !== "LEDGER_DRIFT" &&
		reason !== "TARGET_CHANGED" &&
		reason !== "QUOTE_EXPIRED"
	) {
		return null;
	}
	const rawDiff = Array.isArray(data.diff) ? data.diff : [];
	const diff: ProposalPreviewDiffItem[] = rawDiff
		.map((item) => {
			const rec = asRecord(item);
			const field = readOptionalString(rec, "field");
			const label = readOptionalString(rec, "label");
			if (!field || !label) return null;
			return {
				field,
				label,
				before: readString(rec, "before"),
				after: readString(rec, "after"),
			};
		})
		.filter((item): item is ProposalPreviewDiffItem => item !== null);
	const baseRevisionsRaw = asRecord(data.baseRevisions);
	const baseRevisions: Record<string, string> = {};
	for (const [k, v] of Object.entries(baseRevisionsRaw)) {
		if (typeof v === "string") {
			baseRevisions[k] = v;
		}
	}
	return {
		reason,
		diff,
		refreshedPreview: asRecord(data.refreshedPreview),
		baseRevisions,
	};
}

export function extractProposalLimitData(
	error: unknown,
): ProposalLimitData | null {
	if (
		!(error instanceof ApiError) ||
		error.status !== 409 ||
		error.code !== "PROPOSAL_ACTIVE_LIMIT_EXCEEDED"
	) {
		return null;
	}
	const data = asRecord(asRecord(error.body).data);
	if (typeof data.limit !== "number" || typeof data.activeCount !== "number") {
		return null;
	}
	return {
		limit: data.limit,
		activeCount: data.activeCount,
	};
}
