import type { ProposalViewDto } from "../../proposal/dto/proposal.dto";
import { scanTextForComplianceViolations } from "../compliance/compliance-lexicon";
import { renderSlotPlaceholders } from "./slot-extractor";
import type {
	ResolvedSlot,
	SpecialistFinding,
	StageSignalPayload,
} from "./zhihe.state";

/**
 * 7 类本地确定性事实模板（agent-设计规格.md §6.3 + §9 D-A5）：
 * 当 LLM 合成二次仍未通过规则引擎，或工具已生成有效提案但 LLM 后续故障时兜底输出。
 * 全文零封杀词、全部数字引用确定性槽位、阻断场景一律写明「账本没有任何变化」。
 */

export type FactualTemplateKind =
	| "rate_result"
	| "account_summary"
	| "plan_exposure"
	| "proposal_ready"
	| "clarify_missing_params"
	| "blocked_with_safe_ledger"
	| "empty_ledger";

export interface BuildFactualFallbackParams {
	memberCount: number;
	slotRegistry: Record<string, ResolvedSlot>;
	findings: readonly SpecialistFinding[];
	createdProposal: ProposalViewDto | null;
	stageSignal: StageSignalPayload | null;
	shortCircuitMessage?: string | null;
}

export interface FactualFallbackOutput {
	kind: FactualTemplateKind;
	text: string;
	renderedSlots: Record<string, ResolvedSlot>;
}

function ledgerSubject(memberCount: number): string {
	return memberCount <= 1 ? "你的账本" : "当前团队账本";
}

function confirmLedgerNote(memberCount: number): string {
	return memberCount <= 1
		? "确认后会留存一条账本变更记录，随时可在流水里更正。"
		: "确认后会记入团队账本并保留操作记录，随时可在流水里更正。";
}

function sanitizeUntrustedPlanName(raw: string): string {
	const cleaned = raw
		.replace(/\{\{|\}\}/g, "")
		.replace(/[\r\n\t]+/g, " ")
		.trim()
		.slice(0, 80);
	if (!cleaned) return "未命名计划";
	if (scanTextForComplianceViolations(cleaned).length > 0) {
		return "未命名计划";
	}
	return cleaned;
}

function finalizeFactualOutput(
	output: FactualFallbackOutput,
	subject: string,
): FactualFallbackOutput {
	if (scanTextForComplianceViolations(output.text).length === 0) {
		return output;
	}
	return {
		kind: "blocked_with_safe_ledger",
		text: `抱歉，当前无法完成这次回答的合规与事实核对，${subject}没有任何变化。你可以稍后重试，或直接查看对应页面账本记录。`,
		renderedSlots: {},
	};
}

export function buildFactualFallbackReply(
	params: BuildFactualFallbackParams,
): FactualFallbackOutput {
	const subject = ledgerSubject(params.memberCount);
	return finalizeFactualOutput(buildFactualFallbackReplyInner(params, subject), subject);
}

function buildFactualFallbackReplyInner(
	params: BuildFactualFallbackParams,
	subject: string,
): FactualFallbackOutput {

	// 1. 阻断与短路兜底（blocked_with_safe_ledger）
	if (params.shortCircuitMessage) {
		return {
			kind: "blocked_with_safe_ledger",
			text: params.shortCircuitMessage,
			renderedSlots: {},
		};
	}

	if (params.stageSignal) {
		const prefix = params.stageSignal.message.endsWith("。")
			? params.stageSignal.message
			: `${params.stageSignal.message}。`;
		const safeNote = prefix.includes("没有任何变化")
			? ""
			: `${subject}没有任何变化。`;
		return {
			kind: "blocked_with_safe_ledger",
			text: `${prefix}${safeNote}`,
			renderedSlots: {},
		};
	}

	// 2. 提案已生成但后续合成异常 / 二次拦截（D-A5 保底不丢预演单 → proposal_ready）
	if (params.createdProposal) {
		const id = params.createdProposal.id;
		const targetKey = `prop.${id}.target`;
		const allocKey = `prop.${id}.allocated`;
		const prepKey = `prop.${id}.latest_prep`;
		const actionVerb =
			params.createdProposal.kind === "PLAN_ADJUST" ? "调整" : "新建";
		const parts: string[] = [
			`我已为你整理好${actionVerb}换汇计划的待确认预演单`,
		];
		if (targetKey in params.slotRegistry) {
			parts.push(`目标金额 {{${targetKey}}}`);
		}
		if (allocKey in params.slotRegistry) {
			parts.push(`已计入已有外币 {{${allocKey}}}`);
		}
		if (prepKey in params.slotRegistry) {
			parts.push(`最迟准备日期 {{${prepKey}}}`);
		}
		const template = `${parts.join("，")}。尚未写入${subject}，你可以在右侧存折卡片微调并核对后点击确认记账；${confirmLedgerNote(params.memberCount)}`;
		const { renderedText, renderedSlots } = renderSlotPlaceholders(
			template,
			params.slotRegistry,
		);
		return {
			kind: "proposal_ready",
			text: renderedText,
			renderedSlots,
		};
	}

	// 3. 缺参或需要用户点选计划澄清（clarify_missing_params）
	const clarifyFinding = params.findings.find(
		(f) =>
			f.errorCode === "MISSING_REQUIRED_PARAMS" ||
			f.errorCode === "AMBIGUOUS_TARGET_PLAN",
	);
	if (clarifyFinding) {
		const msg =
			typeof clarifyFinding.rawJson.message === "string"
				? clarifyFinding.rawJson.message
				: "起草换汇预演单还缺少目标币种、目标金额或预期用汇日期，请补充确认后再为你生成预演单。";
		return {
			kind: "clarify_missing_params",
			text: msg,
			renderedSlots: {},
		};
	}

	// 4. 空账本兜底（empty_ledger）
	const emptyFinding = params.findings.find(
		(f) => f.ok && f.rawJson.empty === true,
	);
	if (emptyFinding && Object.keys(params.slotRegistry).length === 0) {
		return {
			kind: "empty_ledger",
			text: `${subject}当前还没有符合条件的账户或计划记录，我不会基于空记录做任何数字推算。你可以在页面建账或先记录一笔持有后，再让我继续核对。`,
			renderedSlots: {},
		};
	}

	// 5. 账户摘要 / 计划敞口 / 牌价确定性槽位拼装
	const rateSlots = Object.values(params.slotRegistry).filter((s) =>
		s.key.startsWith("rate."),
	);
	const acctSlots = Object.values(params.slotRegistry).filter((s) =>
		s.key.startsWith("acct."),
	);
	const planSlots = Object.values(params.slotRegistry).filter((s) =>
		s.key.startsWith("plan."),
	);

	if (acctSlots.length > 0) {
		const refs = acctSlots
			.slice(0, 6)
			.map((s) => `${s.key.split(".").slice(1).join(" ")}：{{${s.key}}}`);
		const { renderedText, renderedSlots } = renderSlotPlaceholders(
			`已核对${subject}实时外币持仓：${refs.join("；")}。以上均为系统精确台账记录。`,
			params.slotRegistry,
		);
		return {
			kind: "account_summary",
			text: renderedText,
			renderedSlots,
		};
	}

	if (planSlots.length > 0) {
		const planNames: string[] = [];
		for (const finding of params.findings) {
			if (finding.toolName !== "list_plan_exposure" || !Array.isArray(finding.rawJson.plans)) {
				continue;
			}
			for (const item of finding.rawJson.plans) {
				if (
					typeof item === "object" &&
					item !== null &&
					"untrustedPlanName" in item &&
					typeof item.untrustedPlanName === "string" &&
					item.untrustedPlanName.trim().length > 0
				) {
					planNames.push(sanitizeUntrustedPlanName(item.untrustedPlanName));
				}
			}
		}
		const nameSuffix =
			planNames.length > 0 ? `（涉及计划：${planNames.slice(0, 5).join("、")}）` : "";
		const refs = planSlots
			.slice(0, 6)
			.map((s) => `${s.key.split(".").slice(2).join(" ")}：{{${s.key}}}`);
		const { renderedText, renderedSlots } = renderSlotPlaceholders(
			`已核对${subject}当前计划排期与缺口${nameSuffix}：${refs.join("；")}。如需生成调整预演单，可以直接告诉我调整方向。`,
			params.slotRegistry,
		);
		return {
			kind: "plan_exposure",
			text: renderedText,
			renderedSlots,
		};
	}

	if (rateSlots.length > 0) {
		const refs = rateSlots.slice(0, 4).map((s) => `{{${s.key}}}（观测时间 ${s.asOf}）`);
		const { renderedText, renderedSlots } = renderSlotPlaceholders(
			`已查询公共参考牌价：${refs.join("；")}。以上仅作客观参考行情展示，不作为操作指令。`,
			params.slotRegistry,
		);
		return {
			kind: "rate_result",
			text: renderedText,
			renderedSlots,
		};
	}

	return {
		kind: "blocked_with_safe_ledger",
		text: `抱歉，当前无法完成这次回答的合规与事实核对，${subject}没有任何变化。你可以稍后重试，或直接查看对应页面账本记录。`,
		renderedSlots: {},
	};
}
