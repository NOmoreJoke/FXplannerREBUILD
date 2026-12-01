import { z } from "zod";
import type {
	ExplicitIntent,
	PageContextType,
	SpecialistId,
} from "./zhihe.state";

/**
 * 确定性意图路由（agent-设计规格.md §2.1 & §2.3）：
 * - 零额外 LLM 跳；
 * - 显式 intent 0 跳直派对应专员；
 * - 单轮最多选 <= 2 个专员，经 Zod `.max(2)` 硬校验。
 */

export const INTENT_ROUTE_SCHEMA = z.object({
	target: z.enum(["direct_reply", "dispatch"]),
	specialists: z
		.array(z.enum(["market", "ledger", "plan", "explainer"]))
		.max(2),
	executionMode: z.enum(["parallel", "sequential"]),
	reason: z.string(),
});

export type IntentRouteDecision = z.infer<typeof INTENT_ROUTE_SCHEMA>;

export interface IntentRouterInput {
	userContent: string;
	explicitIntent?: ExplicitIntent | null;
	pageContextType?: PageContextType | null;
	pageContextId?: string | null;
	hasActiveProposal?: boolean;
}

const PURE_GREETING_RE =
	/^(?:你好[啊呀嘛]?|hi|hello|hey|在吗|你是谁|你能做什么|介绍一下自己|早上好|下午好|晚上好|谢谢|感谢|辛苦了)[！!。.~～\s]*$/i;

const MARKET_RE =
	/(?:汇率|牌价|走势|行情|曲线|历史走势|近\s*(?:7|30|90)\s*天|最高|最低|兑[换人民币美元日元欧元港币英镑澳元加元新元台币韩元]|exchange\s*rate|usd\/cny|cny\/jpy)/i;

const EXPLAINER_CONCEPT_RE =
	/(?:什么意思|什么叫|什么是|如何计算|怎么算|原理|口径|区别|解释|FIFO|先买先用|保守|均衡|积极|排期节奏|预演单.*?(?:怎么|规则|区别))/i;

const LEDGER_READ_RE =
	/(?:余额|持仓|账户|未分配|已分配|敞口|缺口|成本|买入|交易|手续费|待办|提醒|到期|汇总|账本|资金情况|还差多少|有多[少余]|多少(?:USD|JPY|EUR|GBP|HKD|AUD|CAD|SGD|CNY|NZD|TWD|CHF|KRW|THB|MYR|美元|日元|欧元|英镑|港币))/i;

const PLAN_WRITE_RE =
	/(?:建一个|创建一个|新建(?:换汇)?计划|帮我建|起草|做个(?:换汇)?计划|制[定订](?:换汇)?计划|开个(?:换汇)?计划|调整(?:换汇)?计划|修改(?:换汇)?计划|改[成大到为]|把(?:我的|当前|这个)?计划|重新试算|算一个?排期|分几批|预演单)/i;

const CURRENCY_QUERY_RE =
	/(?:USD|JPY|EUR|GBP|HKD|AUD|CAD|SGD|CNY|NZD|TWD|CHF|KRW|THB|MYR|美元|日元|欧元|英镑|港币|澳元|加元|新加坡元|新元|人民币|瑞郎|韩元|泰铢|林吉特)/i;

export function routeZhiheIntent(input: IntentRouterInput): IntentRouteDecision {
	const text = input.userContent.trim();

	// 1. 显式 intent 零跳直派
	if (input.explicitIntent === "plan_create" || input.explicitIntent === "plan_adjust") {
		const specialists: SpecialistId[] =
			input.explicitIntent === "plan_adjust" && LEDGER_READ_RE.test(text)
				? ["ledger", "plan"]
				: ["plan"];
		return INTENT_ROUTE_SCHEMA.parse({
			target: "dispatch",
			specialists,
			executionMode: specialists.length > 1 ? "sequential" : "parallel",
			reason: `explicit_intent:${input.explicitIntent}`,
		});
	}

	if (input.explicitIntent === "ask") {
		if (input.pageContextType === "account") {
			return INTENT_ROUTE_SCHEMA.parse({
				target: "dispatch",
				specialists: MARKET_RE.test(text) ? ["ledger", "market"] : ["ledger"],
				executionMode: "parallel",
				reason: "explicit_ask_account",
			});
		}
		if (input.pageContextType === "report") {
			return INTENT_ROUTE_SCHEMA.parse({
				target: "dispatch",
				specialists: ["ledger", "explainer"],
				executionMode: "sequential",
				reason: "explicit_ask_report",
			});
		}
		if (input.pageContextType === "plan") {
			return INTENT_ROUTE_SCHEMA.parse({
				target: "dispatch",
				specialists: EXPLAINER_CONCEPT_RE.test(text)
					? ["ledger", "explainer"]
					: ["ledger"],
				executionMode: "parallel",
				reason: "explicit_ask_plan",
			});
		}
	}

	// 2. 纯问候 / 能力自述 → direct_reply
	if (PURE_GREETING_RE.test(text)) {
		return INTENT_ROUTE_SCHEMA.parse({
			target: "direct_reply",
			specialists: [],
			executionMode: "parallel",
			reason: "pure_greeting",
		});
	}

	// 3. 多信号组合判定（硬上限 <= 2）
	const picked: SpecialistId[] = [];
	const wantsPlanWrite =
		PLAN_WRITE_RE.test(text) ||
		(input.hasActiveProposal === true &&
			/(?:改为|改成|调[到整成]|分配[调设]?为|target|expectUseDate|prepLeadDays)/i.test(
				text,
			));
	const wantsMarket =
		MARKET_RE.test(text) ||
		(CURRENCY_QUERY_RE.test(text) && !LEDGER_READ_RE.test(text) && !wantsPlanWrite);
	const wantsLedger = LEDGER_READ_RE.test(text);
	const wantsExplainer = EXPLAINER_CONCEPT_RE.test(text);

	// 当明确只是在问概念/规则且没有具体账本或排期起草动词时，优先 explainer（必要时配 ledger）
	if (wantsExplainer && !wantsPlanWrite) {
		if (wantsLedger || input.pageContextType === "plan" || input.pageContextType === "report") {
			return INTENT_ROUTE_SCHEMA.parse({
				target: "dispatch",
				specialists: ["ledger", "explainer"],
				executionMode: "sequential",
				reason: "ledger_with_explainer",
			});
		}
		return INTENT_ROUTE_SCHEMA.parse({
			target: "dispatch",
			specialists: wantsMarket ? ["market", "explainer"] : ["explainer"],
			executionMode: "parallel",
			reason: "explainer_only",
		});
	}

	if (wantsLedger) picked.push("ledger");
	if (wantsMarket && picked.length < 2) picked.push("market");
	if (wantsPlanWrite && picked.length < 2) picked.push("plan");
	if (wantsExplainer && picked.length < 2) picked.push("explainer");

	const capped = picked.slice(0, 2);
	if (capped.length === 0) {
		return INTENT_ROUTE_SCHEMA.parse({
			target: "direct_reply",
			specialists: [],
			executionMode: "parallel",
			reason: "no_domain_signal_direct_reply",
		});
	}

	const needsSequential =
		capped.length === 2 &&
		(capped.includes("plan") || capped.includes("explainer"));

	return INTENT_ROUTE_SCHEMA.parse({
		target: "dispatch",
		specialists: capped,
		executionMode: needsSequential ? "sequential" : "parallel",
		reason: `heuristic:${capped.join("+")}`,
	});
}
