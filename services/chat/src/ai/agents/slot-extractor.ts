import type { ProposalViewDto } from "../../proposal/dto/proposal.dto";
import type { ResolvedSlot } from "./zhihe.state";

/**
 * 确定性槽位抽取、引用反绑与渲染（agent-设计规格.md §6.2）：
 * 全部数值直接源自工具 JSON / ProposalViewDto / 账本修订号，严禁由 LLM 自行计算或改写。
 */

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
	if (typeof value === "string" && value.trim().length > 0) {
		return value.trim();
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return String(value);
	}
	return null;
}

export function normalizeNumericString(raw: string): string {
	const cleaned = raw.replace(/,/g, "").trim();
	if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
		return cleaned;
	}
	const [intPart, decPart] = cleaned.split(".");
	if (!decPart) {
		return intPart ?? cleaned;
	}
	const trimmedDec = decPart.replace(/0+$/, "");
	return trimmedDec.length > 0 ? `${intPart}.${trimmedDec}` : (intPart ?? cleaned);
}

function formatAmountDisplay(value: string, unit: string): string {
	const cleaned = value.trim();
	const parts = cleaned.split(".");
	const intPart = parts[0] ?? cleaned;
	const decPart = parts[1];
	const groupedInt = /^-?\d+$/.test(intPart)
		? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
		: intPart;
	const numberText = decPart !== undefined ? `${groupedInt}.${decPart}` : groupedInt;
	return unit && unit !== "ISO_DATE" && unit !== "COUNT"
		? `${numberText} ${unit}`
		: numberText;
}

function registerSlot(
	registry: Record<string, ResolvedSlot>,
	slot: ResolvedSlot,
): void {
	registry[slot.key] = slot;
}

function extractRateTextSlots(
	rawText: string,
	asOfFallback: string,
	registry: Record<string, ResolvedSlot>,
): void {
	// 单币对或多目标："USD 最新汇率：JPY = 152.3400（数据时间 2026-12-01T12:00:00.000Z）"
	const headerMatch = rawText.match(/^([A-Z]{3})\s+最新汇率：/m);
	const base = headerMatch?.[1];
	if (base) {
		const lineRe = /([A-Z]{3})\s*=\s*(-?\d+(?:\.\d+)?)（数据时间\s*([^）]+)）/g;
		for (const match of rawText.matchAll(lineRe)) {
			const target = match[1];
			const rate = match[2];
			const observedAt = match[3] ?? asOfFallback;
			if (!target || !rate) continue;
			registerSlot(registry, {
				key: `rate.${base}.${target}.latest`,
				value: rate,
				display: `${rate} (${base}/${target})`,
				unit: `${base}/${target}`,
				source: "query_exchange_rate",
				asOf: observedAt,
				baseRevision: null,
			});
		}
		return;
	}

	// 历史走势摘要："USD/JPY 近 30 天历史走势...起点 2026-11-01 = 150.10...终点 2026-11-30 = 152.34...区间最高 2026-11-20 = 154.00...区间最低 2026-11-05 = 149.20"
	const histHeader = rawText.match(/^([A-Z]{3})\/([A-Z]{3})\s+近\s*\d+\s*天历史走势/m);
	if (histHeader) {
		const baseCode = histHeader[1];
		const targetCode = histHeader[2];
		if (!baseCode || !targetCode) return;
		const labels: Array<[string, RegExp]> = [
			["start", /起点\s+(\d{4}-\d{2}-\d{2})\s*=\s*(-?\d+(?:\.\d+)?)/],
			["end", /终点\s+(\d{4}-\d{2}-\d{2})\s*=\s*(-?\d+(?:\.\d+)?)/],
			["high", /区间最高\s+(\d{4}-\d{2}-\d{2})\s*=\s*(-?\d+(?:\.\d+)?)/],
			["low", /区间最低\s+(\d{4}-\d{2}-\d{2})\s*=\s*(-?\d+(?:\.\d+)?)/],
		];
		for (const [suffix, re] of labels) {
			const m = rawText.match(re);
			if (!m?.[1] || !m?.[2]) continue;
			registerSlot(registry, {
				key: `rate.${baseCode}.${targetCode}.hist.${suffix}`,
				value: m[2],
				display: `${m[2]} (${m[1]})`,
				unit: `${baseCode}/${targetCode}`,
				source: "query_exchange_rate",
				asOf: `${m[1]}T00:00:00.000Z`,
				baseRevision: null,
			});
		}
	}
}

export interface ExtractToolSlotsParams {
	toolName: string;
	rawContent: string;
	asOfIso: string;
	ledgerRevisions?: Record<string, string>;
	createdProposal?: ProposalViewDto | null;
}

export function extractSlotsFromToolOutput(
	params: ExtractToolSlotsParams,
): {
	slots: Record<string, ResolvedSlot>;
	parsedJson: Record<string, unknown>;
} {
	const slots: Record<string, ResolvedSlot> = {};
	let parsedJson: Record<string, unknown> = {};

	if (params.toolName === "query_exchange_rate") {
		try {
			const maybeJson = JSON.parse(params.rawContent) as unknown;
			if (isRecord(maybeJson)) {
				parsedJson = maybeJson;
			}
		} catch {
			parsedJson = { text: params.rawContent };
			extractRateTextSlots(params.rawContent, params.asOfIso, slots);
		}
		return { slots, parsedJson };
	}

	try {
		const decoded = JSON.parse(params.rawContent) as unknown;
		if (!isRecord(decoded)) {
			return { slots, parsedJson: { raw: params.rawContent } };
		}
		parsedJson = decoded;
	} catch {
		return { slots, parsedJson: { raw: params.rawContent } };
	}

	if (typeof parsedJson.error === "string") {
		return { slots, parsedJson };
	}

	const revisions = params.ledgerRevisions ?? {};

	if (
		params.toolName === "get_account_summary" &&
		Array.isArray(parsedJson.accounts)
	) {
		const baseCurrency = asString(parsedJson.baseCurrency) ?? "";
		for (const item of parsedJson.accounts) {
			if (!isRecord(item)) continue;
			const ccy = asString(item.currencyCode);
			if (!ccy) continue;
			const rev = revisions[ccy] ?? revisions[baseCurrency] ?? null;
			const mappings: Array<[string, unknown, string]> = [
				["balance", item.balance, ccy],
				["allocated", item.allocatedAmount, ccy],
				["unallocated", item.unallocatedAmount, ccy],
				["avg_cost", item.averageUnitCost, baseCurrency || "COST"],
				["remaining_cost", item.remainingTotalCost, baseCurrency || "COST"],
			];
			for (const [field, rawVal, unit] of mappings) {
				const val = asString(rawVal);
				if (val === null) continue;
				registerSlot(slots, {
					key: `acct.${ccy}.${field}`,
					value: val,
					display: formatAmountDisplay(val, unit),
					unit,
					source: params.toolName,
					asOf: params.asOfIso,
					baseRevision: rev,
				});
			}
		}
		return { slots, parsedJson };
	}

	if (
		params.toolName === "list_plan_exposure" &&
		Array.isArray(parsedJson.plans)
	) {
		for (const item of parsedJson.plans) {
			if (!isRecord(item)) continue;
			const planId = asString(item.id);
			const ccy = asString(item.targetCurrency) ?? "";
			if (!planId || !ccy) continue;
			const rev = revisions[ccy] ?? null;
			const pairs: Array<[string, unknown, string]> = [
				["target", item.targetAmount, ccy],
				["allocated", item.allocatedAmount, ccy],
				["used", item.usedAmount, ccy],
				["remaining_alloc", item.remainingAllocation, ccy],
				["gap", item.gapAmount ?? item.gap, ccy],
				["latest_prep", item.latestPrepDate, "ISO_DATE"],
				["next_installment", item.nextInstallmentAt, "ISO_DATE"],
			];
			for (const [field, rawVal, unit] of pairs) {
				const val = asString(rawVal);
				if (val === null) continue;
				registerSlot(slots, {
					key: `plan.${planId}.${field}`,
					value: val,
					display: unit === "ISO_DATE" ? val.slice(0, 10) : formatAmountDisplay(val, unit),
					unit,
					source: params.toolName,
					asOf: params.asOfIso,
					baseRevision: rev,
				});
			}
		}
		return { slots, parsedJson };
	}

	if (params.toolName === "get_plan_cost_summary") {
		const baseCurrency = asString(parsedJson.baseCurrency) ?? "CNY";
		const list: Record<string, unknown>[] = [];
		if (isRecord(parsedJson.plan)) {
			list.push(parsedJson.plan);
		}
		if (Array.isArray(parsedJson.plans)) {
			for (const p of parsedJson.plans) {
				if (isRecord(p)) list.push(p);
			}
		}
		for (const plan of list) {
			const planId = asString(plan.planId) ?? asString(plan.id);
			const ccy = asString(plan.currencyCode) ?? "";
			if (!planId) continue;
			const rev = ccy ? (revisions[ccy] ?? null) : null;
			const pairs: Array<[string, unknown, string]> = [
				["target", plan.targetAmount, ccy || "FX"],
				["used_qty", plan.usedQuantity, ccy || "FX"],
				["remaining_to_use", plan.remainingToUseAmount, ccy || "FX"],
				["used_total", plan.usedTotalCost, baseCurrency],
				["used_unit", plan.usedUnitCost, baseCurrency],
			];
			for (const [field, rawVal, unit] of pairs) {
				const val = asString(rawVal);
				if (val === null) continue;
				registerSlot(slots, {
					key: `cost.${planId}.${field}`,
					value: val,
					display: formatAmountDisplay(val, unit),
					unit,
					source: params.toolName,
					asOf: params.asOfIso,
					baseRevision: rev,
				});
			}
		}
		return { slots, parsedJson };
	}

	if (
		params.toolName === "list_upcoming_actions" &&
		Array.isArray(parsedJson.upcomingPlans)
	) {
		for (const plan of parsedJson.upcomingPlans) {
			if (!isRecord(plan)) continue;
			const planId = asString(plan.planId);
			const ccy = asString(plan.targetCurrency) ?? "";
			if (!planId || !ccy) continue;
			const rev = revisions[ccy] ?? null;
			const pairs: Array<[string, unknown, string]> = [
				["target", plan.targetAmount, ccy],
				["gap", plan.gapAmount, ccy],
				["latest_prep", plan.latestPrepDate, "ISO_DATE"],
			];
			for (const [field, rawVal, unit] of pairs) {
				const val = asString(rawVal);
				if (val === null) continue;
				registerSlot(slots, {
					key: `plan.${planId}.${field}`,
					value: val,
					display: unit === "ISO_DATE" ? val.slice(0, 10) : formatAmountDisplay(val, unit),
					unit,
					source: params.toolName,
					asOf: params.asOfIso,
					baseRevision: rev,
				});
			}
		}
		return { slots, parsedJson };
	}

	if (
		(params.toolName === "propose_plan_create" ||
			params.toolName === "propose_plan_adjust") &&
		params.createdProposal
	) {
		Object.assign(
			slots,
			extractSlotsFromProposal(params.createdProposal, params.toolName, params.asOfIso),
		);
	}

	return { slots, parsedJson };
}

export function extractSlotsFromProposal(
	proposal: ProposalViewDto,
	source: string = "propose_plan_create",
	asOfIso: string = proposal.createdAt,
): Record<string, ResolvedSlot> {
	const slots: Record<string, ResolvedSlot> = {};
	const preview = isRecord(proposal.previewSnapshot) ? proposal.previewSnapshot : {};
	const input = isRecord(proposal.inputPayload) ? proposal.inputPayload : {};
	const planObj = isRecord(preview.plan) ? preview.plan : preview;
	const adjustObj = isRecord(preview.adjustPreview) ? preview.adjustPreview : {};
	const adjustAfter = isRecord(adjustObj.after) ? adjustObj.after : {};
	const capsObj = isRecord(preview.caps)
		? preview.caps
		: isRecord(adjustObj.caps)
			? adjustObj.caps
			: {};
	const ccy =
		asString(planObj.targetCurrency) ??
		asString(preview.targetCurrency) ??
		asString(input.targetCurrency) ??
		"";
	const rev = ccy ? (proposal.baseRevisions[ccy] ?? null) : null;

	const pairs: Array<[string, unknown, string]> = [
		[
			"target",
			adjustAfter.targetAmount ??
				planObj.targetAmount ??
				input.targetAmount ??
				input.newTargetAmount,
			ccy,
		],
		[
			"allocated",
			adjustAfter.allocAmount ??
				planObj.allocatedAmount ??
				input.allocatedAmount ??
				input.newAllocAmount,
			ccy,
		],
		[
			"gap",
			adjustAfter.gap ?? planObj.gap,
			ccy,
		],
		[
			"latest_prep",
			adjustObj.newLatestPrepDate ?? planObj.latestPrepDate,
			"ISO_DATE",
		],
		[
			"max_allocatable",
			capsObj.limit ?? capsObj.maxAllocatable,
			ccy,
		],
	];

	for (const [field, rawVal, unit] of pairs) {
		const val = asString(rawVal);
		if (val === null) continue;
		registerSlot(slots, {
			key: `prop.${proposal.id}.${field}`,
			value: val,
			display: unit === "ISO_DATE" ? val.slice(0, 10) : formatAmountDisplay(val, unit),
			unit: unit || "FX",
			source,
			asOf: asOfIso,
			baseRevision: rev,
		});
	}

	return slots;
}

const SLOT_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

export function findUnknownSlotPlaceholders(
	text: string,
	slotRegistry: Record<string, ResolvedSlot>,
): string[] {
	const unknown: string[] = [];
	for (const match of text.matchAll(SLOT_PLACEHOLDER_RE)) {
		const key = match[1];
		if (key && !(key in slotRegistry)) {
			unknown.push(key);
		}
	}
	return unknown;
}

export function findMatchingSlotByToken(
	token: string,
	slotRegistry: Record<string, ResolvedSlot>,
): ResolvedSlot | null {
	const numOnlyMatch = token.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/);
	const normalizedNum = numOnlyMatch?.[0]
		? normalizeNumericString(numOnlyMatch[0])
		: null;
	const cleanLower = token.replace(/,/g, "").trim().toLowerCase();

	for (const slot of Object.values(slotRegistry)) {
		if (
			normalizedNum !== null &&
			/^-?\d+(?:\.\d+)?$/.test(slot.value) &&
			normalizeNumericString(slot.value) === normalizedNum
		) {
			return slot;
		}
		if (slot.unit === "ISO_DATE" && slot.value.slice(0, 10) === cleanLower) {
			return slot;
		}
		if (slot.display.replace(/,/g, "").trim().toLowerCase() === cleanLower) {
			return slot;
		}
	}
	return null;
}

export function renderSlotPlaceholders(
	text: string,
	slotRegistry: Record<string, ResolvedSlot>,
): {
	renderedText: string;
	renderedSlots: Record<string, ResolvedSlot>;
} {
	const renderedSlots: Record<string, ResolvedSlot> = {};
	const renderedText = text.replace(SLOT_PLACEHOLDER_RE, (full, rawKey: string) => {
		const key = rawKey.trim();
		const slot = slotRegistry[key];
		if (!slot) return full;
		renderedSlots[key] = slot;
		return slot.display;
	});

	return { renderedText, renderedSlots };
}
