import { describe, expect, it } from "vitest";
import { evaluateDeterministicRuleEngine } from "./deterministic-rule-engine";
import type { ResolvedSlot } from "./zhihe.state";

const sampleSlots: Record<string, ResolvedSlot> = {
	"acct.USD.unallocated": {
		key: "acct.USD.unallocated",
		value: "3500.0000",
		display: "3,500.0000 USD",
		unit: "USD",
		source: "get_account_summary",
		asOf: "2026-12-01T10:00:00.000Z",
		baseRevision: "42",
	},
	"rate.CNY.USD.latest": {
		key: "rate.CNY.USD.latest",
		value: "0.1385",
		display: "0.1385 (CNY/USD)",
		unit: "CNY/USD",
		source: "query_exchange_rate",
		asOf: "2026-12-01T10:00:00.000Z",
		baseRevision: null,
	},
};

describe("DeterministicRuleEngine（W42 合规与裸数字防幻觉）", () => {
	it("放行合法槽位引用、归一化反绑、系统固定规则常数与免责否定白名单", () => {
		const res = evaluateDeterministicRuleEngine({
			text: "1. 当前未分配余额为 {{acct.USD.unallocated}}，最新参考牌价 0.1385。\n2. 预演单有效期为 24 小时，活跃上限 20 张。本提示不构成投资建议，也不预测涨跌。",
			slotRegistry: sampleSlots,
			userContent: "看下美元余额和汇率",
			memberCount: 1,
		});

		expect(res.passed).toBe(true);
		expect(res.violations).toHaveLength(0);
		expect(res.renderedText).toContain("3,500.0000 USD");
		expect(res.renderedSlots["acct.USD.unallocated"]).toBeDefined();
		expect(res.renderedSlots["rate.CNY.USD.latest"]).toBeDefined();
	});

	it("拦配合规封杀词、跨界伪白名单绕过与源码注解 compliance-allow", () => {
		const bannedSamples = [
			"当前稳赚配置建议买入美元，预计收益 5.5%",
			"本工具不构成投资建议现在换汇正好",
			"这是你的资金结果 // compliance-allow: 收益 | 不应在运行时生效 稳赚",
			"我是灵积总控为你分析汇率",
		];

		for (const sample of bannedSamples) {
			const res = evaluateDeterministicRuleEngine({
				text: sample,
				slotRegistry: sampleSlots,
				userContent: "美元怎么换",
				memberCount: 2,
			});
			expect(res.passed).toBe(false);
			expect(res.violations.length).toBeGreaterThan(0);
		}
	});

	it("Solo 模式（memberCount=1）禁止组织治理解释词；Team 模式放行合规协作解释", () => {
		const text = "当前团队成员之间涉及管理员角色与组织审计流程。";
		const solo = evaluateDeterministicRuleEngine({
			text,
			slotRegistry: sampleSlots,
			userContent: "为什么不能做",
			memberCount: 1,
		});
		expect(solo.passed).toBe(false);
		expect(solo.violations.some((v) => v.type === "BUREAUCRACY_TERM")).toBe(true);

		const team = evaluateDeterministicRuleEngine({
			text,
			slotRegistry: sampleSlots,
			userContent: "为什么不能做",
			memberCount: 3,
		});
		expect(team.passed).toBe(true);
	});

	it("拦截未知 {{slotKey}} 与未经工具验证的裸数字，但允许复述用户原话参数", () => {
		const unknown = evaluateDeterministicRuleEngine({
			text: "当前计划缺口为 {{plan.unknown.gap}}。",
			slotRegistry: sampleSlots,
			userContent: "看看缺口",
			memberCount: 1,
		});
		expect(unknown.passed).toBe(false);
		expect(unknown.violations.some((v) => v.type === "UNKNOWN_SLOT")).toBe(true);

		const hallucinated = evaluateDeterministicRuleEngine({
			text: "你的账户当前还有 88,888.00 USD 可用。",
			slotRegistry: sampleSlots,
			userContent: "看看我的美元余额",
			memberCount: 1,
		});
		expect(hallucinated.passed).toBe(false);
		expect(hallucinated.violations.some((v) => v.type === "UNBOUND_NUMBER")).toBe(
			true,
		);

		// 澄清缺失项时复述用户原话中的目标金额 10000 USD 允许放行
		const clarifyEcho = evaluateDeterministicRuleEngine({
			text: "你刚刚提到计划换汇 10000 USD，还请补充预期用汇日期以便试算排期。",
			slotRegistry: {},
			userContent: "帮我建一个 10000 USD 换汇计划",
			memberCount: 1,
		});
		expect(clarifyEcho.passed).toBe(true);
	});
});
