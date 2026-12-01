import { scanTextForComplianceViolations } from "../compliance/compliance-lexicon";
import {
	findMatchingSlotByToken,
	findUnknownSlotPlaceholders,
	normalizeNumericString,
	renderSlotPlaceholders,
} from "./slot-extractor";
import type { ResolvedSlot, RuleViolation } from "./zhihe.state";

/**
 * 第 1 层确定性规则与槽位防幻觉校验引擎（agent-设计规格.md §6.3）：
 * - 同源合规词库 scanTextForComplianceViolations（仅认免责否定白名单，绝不识别源码 compliance-allow）
 * - Solo（memberCount === 1）额外禁止企业权限/审计术语
 * - `{{slotKey}}` 未注册键拦截 + 槽位外裸数字防幻觉检测
 */

const SOLO_BUREAUCRACY_PATTERNS: ReadonlyArray<{ term: string; pattern: RegExp }> = [
	{ term: "组织审计", pattern: /组织审计/ },
	{ term: "管理员角色", pattern: /管理员角色/ },
	{ term: "权限分级", pattern: /需要.{0,8}权限/ },
];

// 系统固定规则文案常数，不涉及账本或行情实数，显式放行（§6.3）
const FIXED_RULE_CONSTANTS_RE =
	/(?:第\s*[1-3]\s*步|5\s*分钟|24\s*小时|20\s*张|3\s*批|1\s*[~～-]\s*30\s*天|18\s*岁|1\s*[~～-]\s*5\s*个|1\s*[~～-]\s*365\s*天)/g;

// 行首有序列表标号，例如 "1. "、"2、"
const ORDERED_LIST_PREFIX_RE = /(^|\n)\s*\d{1,2}\s*[.、)）]\s*/g;

// {{slotKey}} 占位符整体剔除后，再扫残留的裸业务数字
const SLOT_PLACEHOLDER_STRIP_RE = /\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/g;

// ISO 观测时间戳或日期字面量
const DATE_OR_TS_RE =
	/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z?)?\b|\b\d{4}年\d{1,2}月\d{1,2}日\b/g;

const CURRENCY_UNITS_PATTERN =
	"(?:%|HKD|USD|GBP|AUD|CAD|CNY|JPY|EUR|SGD|NZD|TWD|CHF|KRW|THB|MYR|美元|日元|欧元|英镑|港币|澳元|加元|新加坡元|新元|人民币|新西兰元|纽元|新台币|台币|瑞郎|瑞士法郎|韩元|泰铢|林吉特|马币|元|万|千)";

const AMOUNT_CONTEXT_PREFIX_RE =
	/(?:余额|目标(?:金额)?|分配|已分配|未分配|缺口|还差|成本|手续费|买入|卖出|金额|准备|汇率|牌价)[：:\s为是到有]*(\d{2,}(?:,\d{3})*(?:\.\d+)?)/g;

// 业务数值：带小数的浮点、千分位数值、百分比、带前缀或后缀币种单位、或 ≥3 位独立业务整数
const BUSINESS_NUMBER_RE = new RegExp(
	`(?<![A-Za-z0-9_.-])(?:${CURRENCY_UNITS_PATTERN}\\s*(?:\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)|(?:\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+\\.\\d+)\\s*${CURRENCY_UNITS_PATTERN}?|\\d{2,}\\s*${CURRENCY_UNITS_PATTERN}|\\d{3,})(?![A-Za-z0-9_.-])`,
	"gi",
);

function extractUserInputNumericTokens(userContent: string): Set<string> {
	const set = new Set<string>();
	for (const match of userContent.matchAll(/\b\d{4}-\d{2}-\d{2}\b|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g)) {
		const raw = match[0];
		if (!raw) continue;
		set.add(raw);
		set.add(normalizeNumericString(raw));
	}
	return set;
}

export interface EvaluateRuleEngineInput {
	text: string;
	slotRegistry: Record<string, ResolvedSlot>;
	userContent: string;
	memberCount: number;
	allowUserNumberEcho?: boolean;
}

export interface EvaluateRuleEngineResult {
	passed: boolean;
	violations: RuleViolation[];
	renderedText: string;
	renderedSlots: Record<string, ResolvedSlot>;
}

export function evaluateDeterministicRuleEngine(
	input: EvaluateRuleEngineInput,
): EvaluateRuleEngineResult {
	const violations: RuleViolation[] = [];

	// 1. 同源合规封杀词检查（绝不认 compliance-allow）
	const complianceMatches = scanTextForComplianceViolations(input.text);
	for (const match of complianceMatches) {
		if (match.category === "LEGACY_BRAND_OR_BUREAUCRACY") {
			violations.push({
				type: "BUREAUCRACY_TERM",
				term: match.term,
				detail: `禁止输出后台/旧品牌词「${match.term}」：${match.reason}`,
			});
		} else {
			violations.push({
				type: "COMPLIANCE_TERM",
				term: match.term,
				detail: `命中合规封杀词「${match.term}」：${match.reason}`,
			});
		}
	}

	// 2. Solo（memberCount === 1）禁止组织治理解释词
	if (input.memberCount <= 1) {
		for (const item of SOLO_BUREAUCRACY_PATTERNS) {
			if (item.pattern.test(input.text)) {
				violations.push({
					type: "BUREAUCRACY_TERM",
					term: item.term,
					detail: `个人单人账本下禁止暴露团队治理术语「${item.term}」`,
				});
			}
		}
	}

	// 3. 未知槽位 Key 检测
	const unknownSlots = findUnknownSlotPlaceholders(input.text, input.slotRegistry);
	for (const key of unknownSlots) {
		violations.push({
			type: "UNKNOWN_SLOT",
			token: key,
			detail: `引用了当前工具结果中不存在的槽位 {{${key}}}`,
		});
	}

	// 4. 渲染合法槽位，同时对剩余文本做裸数字反绑与防幻觉检测
	const { renderedText, renderedSlots } = renderSlotPlaceholders(
		input.text,
		input.slotRegistry,
	);
	const userNumericTokens = extractUserInputNumericTokens(input.userContent);

	const stripped = input.text
		.replace(SLOT_PLACEHOLDER_STRIP_RE, " ")
		.replace(FIXED_RULE_CONSTANTS_RE, " ")
		.replace(ORDERED_LIST_PREFIX_RE, "$1 ");

	// 4a. 业务日期 / 时间戳检测（须能在 slotRegistry 或用户原话中找到来源）
	for (const match of stripped.matchAll(DATE_OR_TS_RE)) {
		const token = match[0];
		if (!token) continue;
		const matchedSlot = findMatchingSlotByToken(token, input.slotRegistry);
		if (matchedSlot) {
			renderedSlots[matchedSlot.key] = matchedSlot;
			continue;
		}
		if (input.allowUserNumberEcho !== false && userNumericTokens.has(token)) {
			continue;
		}
		// 仅精确匹配实际采集到的观测 ISO 串，或行情类日期串（绝不放行编造的同一天不同时分秒）
		const isExactSlotAsOf = Object.values(input.slotRegistry).some(
			(s) =>
				token === s.asOf ||
				(s.source === "query_exchange_rate" &&
					token.length === 10 &&
					token === s.asOf.slice(0, 10)),
		);
		if (isExactSlotAsOf) continue;

		violations.push({
			type: "UNBOUND_NUMBER",
			token,
			detail: `日期或时间「${token}」在工具实况与输入中找不到精确来源`,
		});
	}

	// 4b. 业务数值与上下文数字检测（先移除已校验日期避免拆出年份/月份误报）
	const strippedWithoutDates = stripped.replace(DATE_OR_TS_RE, " ");
	const candidateTokens: Array<{ full: string; numToken: string }> = [];
	const seenCandidateOffsets = new Set<string>();

	for (const match of strippedWithoutDates.matchAll(AMOUNT_CONTEXT_PREFIX_RE)) {
		const numToken = match[1];
		if (!numToken) continue;
		const key = `${match.index ?? 0}:${numToken}`;
		if (!seenCandidateOffsets.has(key)) {
			seenCandidateOffsets.add(key);
			candidateTokens.push({ full: match[0].trim(), numToken });
		}
	}
	for (const match of strippedWithoutDates.matchAll(BUSINESS_NUMBER_RE)) {
		const full = match[0]?.trim();
		if (!full) continue;
		const numMatch = full.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/);
		const numToken = numMatch?.[0];
		if (!numToken) continue;
		const dup = candidateTokens.some(
			(c) =>
				c.numToken === numToken &&
				Math.abs(full.length - c.full.length) >= 0 &&
				(c.full.includes(full) || full.includes(c.full)),
		);
		if (!dup) {
			candidateTokens.push({ full, numToken });
		}
	}

	for (const { full, numToken } of candidateTokens) {
		const matchedSlot = findMatchingSlotByToken(numToken, input.slotRegistry);
		if (matchedSlot) {
			renderedSlots[matchedSlot.key] = matchedSlot;
			continue;
		}

		const normalized = normalizeNumericString(numToken);
		if (
			input.allowUserNumberEcho !== false &&
			(userNumericTokens.has(numToken) || userNumericTokens.has(normalized))
		) {
			continue;
		}

		violations.push({
			type: "UNBOUND_NUMBER",
			token: full,
			detail: `业务数字「${full}」未绑定任何已核实的工具槽位`,
		});
	}

	return {
		passed: violations.length === 0,
		violations,
		renderedText,
		renderedSlots,
	};
}
