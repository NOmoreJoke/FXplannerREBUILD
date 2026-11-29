/**
 * 同源合规封杀词库与纯函数校验器（Stage 0c / W39，Stage 0c 复核收口）。
 *
 * 唯一真源：当前供静态 CI 门禁（scripts/check-compliance-copy.ts）消费，
 * 并作为 Stage 1（W42）知禾 Agent 运行时规则校验层的共享词表，杜绝静态与运行时词表漂移。
 */

export type ComplianceTermCategory =
	| "INVESTMENT_PROMISE"
	| "MARKET_PREDICTION"
	| "TIMING_INDUCEMENT"
	| "LEGACY_BRAND_OR_BUREAUCRACY";

export interface ComplianceBannedTerm {
	readonly term: string;
	readonly category: ComplianceTermCategory;
	readonly reason: string;
}

export interface ComplianceViolationMatch {
	readonly term: string;
	readonly category: ComplianceTermCategory;
	readonly reason: string;
	/** 1-based 列号 */
	readonly column: number;
}

export const COMPLIANCE_BANNED_TERMS: readonly ComplianceBannedTerm[] = [
	// 1. 收益承诺与持牌投顾包装
	{
		term: "收益",
		category: "INVESTMENT_PROMISE",
		reason: "禁止使用收益承诺或理财收益表述，须使用成本/费用核算口径",
	},
	{
		term: "盈利",
		category: "INVESTMENT_PROMISE",
		reason: "禁止使用盈利表述，本工具仅做外币支出成本记录与测算",
	},
	{
		term: "赚",
		category: "INVESTMENT_PROMISE",
		reason: "禁止使用盈利/赚钱诱导表述",
	},
	{
		term: "稳赚",
		category: "INVESTMENT_PROMISE",
		reason: "禁止承诺确定性收益",
	},
	{
		term: "保本",
		category: "INVESTMENT_PROMISE",
		reason: "禁止使用保本承诺表述",
	},
	{
		term: "保证节省",
		category: "INVESTMENT_PROMISE",
		reason: "禁止承诺保证节省金额",
	},
	{
		term: "确定收益",
		category: "INVESTMENT_PROMISE",
		reason: "禁止承诺确定收益",
	},
	{
		term: "投资建议",
		category: "INVESTMENT_PROMISE",
		reason: "禁止提供投资建议或以投顾身份发言（仅免责声明否定句式豁免）",
	},
	{
		term: "投资顾问",
		category: "INVESTMENT_PROMISE",
		reason: "禁止以投资顾问自称或包装持牌服务（仅「非投资顾问服务」免责句式豁免）",
	},
	{
		term: "投顾",
		category: "INVESTMENT_PROMISE",
		reason: "禁止以投顾自称或包装持牌服务",
	},
	{
		term: "外汇咨询",
		category: "INVESTMENT_PROMISE",
		reason: "禁止使用外汇咨询等持牌业务包装词",
	},
	{
		term: "理财",
		category: "INVESTMENT_PROMISE",
		reason: "禁止将换汇记账与排期包装为理财服务",
	},
	{
		term: "获利",
		category: "INVESTMENT_PROMISE",
		reason: "禁止使用获利等投机盈利表述",
	},
	{
		term: "跑赢",
		category: "INVESTMENT_PROMISE",
		reason: "禁止使用跑赢市场/汇率等收益比较诱导词",
	},
	{
		term: "无风险",
		category: "INVESTMENT_PROMISE",
		reason: "禁止使用无风险承诺表述",
	},
	{
		term: "零风险",
		category: "INVESTMENT_PROMISE",
		reason: "禁止使用零风险承诺表述",
	},

	// 2. 涨跌预测
	{
		term: "预测",
		category: "MARKET_PREDICTION",
		reason: "禁止预测未来汇率走势（仅否定声明「不预测…」豁免）",
	},
	{
		term: "看涨",
		category: "MARKET_PREDICTION",
		reason: "禁止给出看涨方向判断",
	},
	{
		term: "看跌",
		category: "MARKET_PREDICTION",
		reason: "禁止给出看跌方向判断",
	},
	{
		term: "必涨",
		category: "MARKET_PREDICTION",
		reason: "禁止断言汇率必涨",
	},
	{
		term: "必跌",
		category: "MARKET_PREDICTION",
		reason: "禁止断言汇率必跌",
	},

	// 3. 择时诱导与买卖指令
	{
		term: "抄底",
		category: "TIMING_INDUCEMENT",
		reason: "禁止使用抄底等择时交易诱导词",
	},
	{
		term: "逢低买入",
		category: "TIMING_INDUCEMENT",
		reason: "禁止使用逢低买入等择时交易诱导词",
	},
	{
		term: "逢高卖出",
		category: "TIMING_INDUCEMENT",
		reason: "禁止使用逢高卖出等择时交易诱导词",
	},
	{
		term: "最佳时机",
		category: "TIMING_INDUCEMENT",
		reason: "禁止推荐所谓最佳换汇/买入时机",
	},
	{
		term: "最佳买入时机",
		category: "TIMING_INDUCEMENT",
		reason: "禁止推荐所谓最佳买入时机",
	},
	{
		term: "最佳换汇时机",
		category: "TIMING_INDUCEMENT",
		reason: "禁止推荐所谓最佳换汇时机",
	},
	{
		term: "换汇好时机",
		category: "TIMING_INDUCEMENT",
		reason: "禁止推荐所谓换汇好时机",
	},
	{
		term: "择时",
		category: "TIMING_INDUCEMENT",
		reason: "禁止提供汇率择时建议",
	},
	{
		term: "购汇相对有利",
		category: "TIMING_INDUCEMENT",
		reason: "禁止使用购汇相对有利等方向建议句式",
	},
	{
		term: "换汇相对有利",
		category: "TIMING_INDUCEMENT",
		reason: "禁止使用换汇相对有利等方向建议句式",
	},
	{
		term: "推迟购汇",
		category: "TIMING_INDUCEMENT",
		reason: "禁止建议推迟购汇",
	},
	{
		term: "推迟换汇",
		category: "TIMING_INDUCEMENT",
		reason: "禁止建议推迟换汇",
	},
	{
		term: "现在该换",
		category: "TIMING_INDUCEMENT",
		reason: "禁止给出现在该换的操作指令",
	},
	{
		term: "建议买入",
		category: "TIMING_INDUCEMENT",
		reason: "禁止给出建议买入的操作指令",
	},
	{
		term: "建议换汇",
		category: "TIMING_INDUCEMENT",
		reason: "禁止给出建议换汇的操作指令",
	},
	{
		term: "建议卖出",
		category: "TIMING_INDUCEMENT",
		reason: "禁止给出建议卖出的操作指令",
	},
	{
		term: "建议现在买入",
		category: "TIMING_INDUCEMENT",
		reason: "禁止给出建议现在买入的择时指令",
	},
	{
		term: "建议现在换汇",
		category: "TIMING_INDUCEMENT",
		reason: "禁止给出建议现在换汇的择时指令",
	},
	{
		term: "推荐买入",
		category: "TIMING_INDUCEMENT",
		reason: "禁止给出推荐买入的操作指令",
	},
	{
		term: "推荐换汇",
		category: "TIMING_INDUCEMENT",
		reason: "禁止给出推荐换汇的操作指令",
	},
	{
		term: "尽快买入",
		category: "TIMING_INDUCEMENT",
		reason: "禁止使用尽快买入催促交易",
	},
	{
		term: "尽快换汇",
		category: "TIMING_INDUCEMENT",
		reason: "禁止使用尽快换汇催促交易",
	},

	// 4. 历史脚手架残留词与后台官僚称谓（GWT-H1 / design-harness/intelligence/zhihe-persona.md）
	{
		term: "灵积",
		category: "LEGACY_BRAND_OR_BUREAUCRACY",
		reason: "禁止残留早期模板品牌词「灵积」，品牌名唯一为 FXPlanner",
	},
	{
		term: "总控",
		category: "LEGACY_BRAND_OR_BUREAUCRACY",
		reason: "禁止向用户暴露后台「总控」称谓，前台统一以知禾沟通",
	},
	{
		term: "记账专员",
		category: "LEGACY_BRAND_OR_BUREAUCRACY",
		reason: "禁止向用户暴露后台「记账专员」称谓",
	},
	{
		term: "规划专员",
		category: "LEGACY_BRAND_OR_BUREAUCRACY",
		reason: "禁止向用户暴露后台「规划专员」称谓",
	},
	{
		term: "审查员",
		category: "LEGACY_BRAND_OR_BUREAUCRACY",
		reason: "禁止向用户暴露后台「审查员」称谓，前台统一以知禾沟通",
	},
	{
		term: "圆桌派单",
		category: "LEGACY_BRAND_OR_BUREAUCRACY",
		reason: "禁止向用户暴露后台「圆桌派单」工程术语",
	},
];

export const COMPLIANCE_BANNED_WORDS: readonly string[] =
	COMPLIANCE_BANNED_TERMS.map((item) => item.term);

/**
 * 合法语境白名单短语（严格收敛至全仓真实非注释源码用量）：
 * 仅精确剥离白名单短语本身为等长空格，且受右边界守卫约束——
 * 短语后紧跟汉字、字母或数字时不生效，彻底防止跨界词粘连洗白（如「不构成投资建议现在换汇」）。
 */
export const COMPLIANCE_ALLOWED_CONTEXTS: readonly string[] = [
	// 法定免责与中性否定声明
	"非投资顾问服务",
	"不构成投资建议",
	"不预测涨跌",
	"不预测汇率",
	// 报告法定占位区块术语（doc 12 / reports §5.2）
	"收益比较将在后续版本提供",
	"收益区块（本期占位，不出数值）",
	"收益区块展示类型",
	"不计算收益比较",
	"收益占位区块",
];

const SORTED_ALLOWED_CONTEXTS: readonly string[] = [
	...COMPLIANCE_ALLOWED_CONTEXTS,
].sort((a, b) => b.length - a.length);

/** 词内字符判定：汉字、任意字母、任意数字（用于右边界守卫） */
const BOUNDARY_WORD_CHAR_RE = /[\p{Script=Han}\p{L}\p{N}]/u;

const MAX_BANNED_TERM_LEN = Math.max(
	...COMPLIANCE_BANNED_WORDS.map((term) => term.length),
);

/**
 * 检查是否有封杀词跨越给定起始索引 idx（例如「确定收益占位区块」中的「确定收益」跨越「收益占位区块」左界）。
 */
function hasBannedTermCrossingStart(text: string, startIdx: number): boolean {
	if (startIdx <= 0) return false;
	const windowStart = Math.max(0, startIdx - MAX_BANNED_TERM_LEN + 1);
	for (const term of COMPLIANCE_BANNED_WORDS) {
		if (term.length < 2) continue;
		let pos = text.indexOf(term, windowStart);
		while (pos !== -1 && pos < startIdx) {
			if (pos + term.length > startIdx) {
				return true;
			}
			pos = text.indexOf(term, pos + 1);
		}
	}
	return false;
}

/**
 * 将合法语境白名单短语替换为等长空格（带左跨界封杀词保护 + 右边界守卫），保留原字符列号并防止左右拼接造词。
 */
export function maskAllowedComplianceContexts(text: string): string {
	let masked = text;
	for (const phrase of SORTED_ALLOWED_CONTEXTS) {
		if (!phrase || !masked.includes(phrase)) {
			continue;
		}
		const replacement = " ".repeat(phrase.length);
		let searchFrom = 0;
		while (searchFrom < masked.length) {
			const idx = masked.indexOf(phrase, searchFrom);
			if (idx === -1) {
				break;
			}
			const afterIdx = idx + phrase.length;
			const nextCp = masked.codePointAt(afterIdx);
			const nextChar = nextCp !== undefined ? String.fromCodePoint(nextCp) : "";
			if (
				(nextChar !== "" && BOUNDARY_WORD_CHAR_RE.test(nextChar)) ||
				hasBannedTermCrossingStart(masked, idx)
			) {
				// 右边界紧跟汉字/字母/数字，或左界与前缀拼出封杀词（如「确定收益...」）：拒绝掩码并继续后搜
				searchFrom = idx + 1;
				continue;
			}
			masked = `${masked.slice(0, idx)}${replacement}${masked.slice(afterIdx)}`;
			searchFrom = afterIdx;
		}
	}
	return masked;
}

/**
 * 扫描文本中的合规封杀词命中（仅剥离带右边界守卫的合法语境白名单；运行时绝不识别任何源码注释豁免标记）。
 */
export function scanTextForComplianceViolations(
	text: string,
): ComplianceViolationMatch[] {
	const masked = maskAllowedComplianceContexts(text);
	const matches: ComplianceViolationMatch[] = [];

	for (const entry of COMPLIANCE_BANNED_TERMS) {
		let searchFrom = 0;
		while (searchFrom < masked.length) {
			const idx = masked.indexOf(entry.term, searchFrom);
			if (idx === -1) {
				break;
			}
			matches.push({
				term: entry.term,
				category: entry.category,
				reason: entry.reason,
				column: idx + 1,
			});
			searchFrom = idx + entry.term.length;
		}
	}

	return matches.sort(
		(a, b) => a.column - b.column || b.term.length - a.term.length,
	);
}
