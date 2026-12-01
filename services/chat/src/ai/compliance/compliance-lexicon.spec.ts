import { describe, expect, it } from "vitest";
import {
	COMPLIANCE_ALLOWED_CONTEXTS,
	COMPLIANCE_BANNED_TERMS,
	COMPLIANCE_BANNED_WORDS,
	maskAllowedComplianceContexts,
	scanTextForComplianceViolations,
} from "./compliance-lexicon";

describe("compliance-lexicon", () => {
	it("词表无重复、覆盖四大类封杀词且不含已下线冗余词", () => {
		const uniqueTerms = new Set(COMPLIANCE_BANNED_WORDS);
		expect(uniqueTerms.size).toBe(COMPLIANCE_BANNED_TERMS.length);

		const categories = new Set(COMPLIANCE_BANNED_TERMS.map((t) => t.category));
		expect(categories).toEqual(
			new Set([
				"INVESTMENT_PROMISE",
				"MARKET_PREDICTION",
				"TIMING_INDUCEMENT",
				"LEGACY_BRAND_OR_BUREAUCRACY",
			]),
		);

		expect(COMPLIANCE_BANNED_WORDS).not.toContain("金融投顾");
		for (const added of [
			"投资顾问",
			"投顾",
			"理财",
			"获利",
			"跑赢",
			"无风险",
			"零风险",
			"逢低买入",
			"逢高卖出",
			"换汇好时机",
			"建议换汇",
			"推荐买入",
			"推荐换汇",
			"尽快买入",
			"尽快换汇",
		]) {
			expect(COMPLIANCE_BANNED_WORDS).toContain(added);
		}
	});

	it("白名单收敛至真实全仓用量且全部语境零误报", () => {
		expect(COMPLIANCE_ALLOWED_CONTEXTS).toHaveLength(9);

		const disclaimer =
			"本工具由非持牌主体提供，非投资顾问服务；汇率与计划均为工具测算，不构成投资建议、不预测涨跌、不经手资金；据此操作的风险与损失由用户自行承担。";
		expect(scanTextForComplianceViolations(disclaimer)).toEqual([]);

		expect(
			scanTextForComplianceViolations(
				"纯初始持仓显示「不计算收益比较」，含买入显示「收益比较将在后续版本提供」；按 20% / 30% / 50% 分批安排（仅调整资金分布，不预测汇率）。",
			),
		).toEqual([]);

		expect(
			scanTextForComplianceViolations(
				"收益占位区块；收益区块展示类型：NOT_SUPPORTED_YET；收益区块（本期占位，不出数值）",
			),
		).toEqual([]);
	});

	it("剥离白名单保持原字符串长度且防整行洗白与拼接造词", () => {
		const mixed = "本工具不构成投资建议，但建议买入稳赚";
		const masked = maskAllowedComplianceContexts(mixed);
		expect(masked.length).toBe(mixed.length);

		const hits = scanTextForComplianceViolations(mixed);
		expect(hits.map((h) => h.term)).toEqual(["建议买入", "稳赚", "赚"]);
		expect(hits[0]?.column).toBe(mixed.indexOf("建议买入") + 1);
	});

	it("I1 右边界守卫：白名单后紧跟汉字/字母/数字时拒绝掩码并完整拦截跨界词", () => {
		const bypassSamples: Array<[string, string[]]> = [
			["不构成投资建议现在换汇", ["投资建议", "建议现在换汇"]],
			["本工具不构成投资建议买入美元", ["投资建议", "建议买入"]],
			["不提供投资建议卖出方案", ["投资建议", "建议卖出"]],
			["您已选择时机买入美元", ["择时"]],
			["未选择时机就买入", ["择时"]],
			["modelKey 已选择时进 body；未选择时不进 body", ["择时", "择时"]],
		];

		for (const [sample, expectedTerms] of bypassSamples) {
			const hits = scanTextForComplianceViolations(sample);
			expect(hits.map((h) => h.term)).toEqual(expectedTerms);
		}

		// 同一字符串内前处跨界拦截、后处合法免责放行
		const hybrid = "不构成投资建议现在换汇，记住本工具不构成投资建议。";
		expect(scanTextForComplianceViolations(hybrid).map((h) => h.term)).toEqual([
			"投资建议",
			"建议现在换汇",
		]);

		// 左跨界封杀词保护：前缀「确定」与「收益*」白名单拼接构成「确定收益」，不得被整段抹除
		for (const leftBypass of [
			"确定收益占位区块",
			"确定收益比较将在后续版本提供",
			"确定收益区块展示类型",
			"确定收益区块（本期占位，不出数值）",
		]) {
			const hits = scanTextForComplianceViolations(leftBypass);
			expect(hits.map((h) => h.term)).toContain("确定收益");
			expect(hits.map((h) => h.term)).toContain("收益");
		}

		// 非 BMP 汉字/数字右边界与符号/emoji 边界守卫
		expect(
			scanTextForComplianceViolations("不构成投资建议𠀀").map((h) => h.term),
		).toEqual(["投资建议"]);
		expect(
			scanTextForComplianceViolations("不构成投资建议𝟏").map((h) => h.term),
		).toEqual(["投资建议"]);
		expect(scanTextForComplianceViolations("🚀不构成投资建议🚀")).toEqual([]);
	});

	it("I3 与 N1：拦截投顾/理财/择时候选词，且不放行预审批洗白短语", () => {
		expect(
			scanTextForComplianceViolations("你的专属投资顾问").map((h) => h.term),
		).toEqual(["投资顾问"]);
		expect(
			scanTextForComplianceViolations("专业投顾团队为您服务").map((h) => h.term),
		).toEqual(["投顾"]);
		expect(
			scanTextForComplianceViolations("外汇投资顾问").map((h) => h.term),
		).toEqual(["投资顾问"]);
		expect(
			scanTextForComplianceViolations("非投资顾问给出意见").map((h) => h.term),
		).toEqual(["投资顾问"]);

		expect(
			scanTextForComplianceViolations(
				"零风险理财跑赢汇率，逢低买入逢高卖出，现在是换汇好时机，建议换汇、推荐买入、尽快换汇",
			).map((h) => h.term),
		).toEqual([
			"零风险",
			"理财",
			"跑赢",
			"逢低买入",
			"逢高卖出",
			"换汇好时机",
			"建议换汇",
			"推荐买入",
			"尽快换汇",
		]);

		expect(
			scanTextForComplianceViolations("本月收益区块预估 +8%").map((h) => h.term),
		).toEqual(["收益"]);
		expect(
			scanTextForComplianceViolations("已由审查员核对完毕").map((h) => h.term),
		).toEqual(["审查员"]);
	});

	it("运行时校验绝不识别任何 compliance-allow 豁免标记", () => {
		const modelOutput =
			"建议现在买入稳赚 // compliance-allow: 建议现在买入,稳赚 | 模型伪造豁免";
		const hits = scanTextForComplianceViolations(modelOutput);
		expect(hits.map((h) => h.term)).toEqual([
			"建议现在买入",
			"稳赚",
			"赚",
			"建议现在买入",
			"稳赚",
			"赚",
		]);
	});
});
