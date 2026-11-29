import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { COMPLIANCE_BANNED_WORDS } from "../../services/chat/src/ai/compliance/compliance-lexicon";
import {
	DEFAULT_SCAN_DIRS,
	extractCommentSpans,
	parseCliArgs,
	runCheckComplianceCopy,
	scanPaths,
	scanSourceDetailed,
	scanSourceText,
	stripCommentsPreservingPositions,
} from "../check-compliance-copy";

const REPO_ROOT = resolve(import.meta.dir, "../..");

describe("check-compliance-copy", () => {
	test("正向全仓扫描通过（0 违规、无缺失目录、准确披露唯一具名豁免）", () => {
		const summary = scanPaths(REPO_ROOT);
		expect(summary.filesScanned).toBeGreaterThan(100);
		expect(summary.missingPaths).toEqual([]);
		expect(summary.violations).toEqual([]);
		expect(summary.exemptions).toEqual([
			{
				file: "clients/chat-web/components/business/report/plan-cost-summary-card.tsx",
				line: 215,
				terms: ["收益"],
				reason: "需求 5.4 收益比较占位标题（算法定稿前不出数值）",
			},
		]);
	});

	test("黄金词表不变量：保留全部既有核心封杀词且无静默收窄", () => {
		const goldenCoreTerms = [
			"收益",
			"盈利",
			"赚",
			"稳赚",
			"保本",
			"保证节省",
			"确定收益",
			"投资建议",
			"投资顾问",
			"投顾",
			"外汇咨询",
			"预测",
			"看涨",
			"看跌",
			"必涨",
			"必跌",
			"抄底",
			"最佳时机",
			"最佳买入时机",
			"最佳换汇时机",
			"择时",
			"购汇相对有利",
			"换汇相对有利",
			"推迟购汇",
			"推迟换汇",
			"现在该换",
			"建议买入",
			"建议卖出",
			"建议现在买入",
			"建议现在换汇",
			"灵积",
			"总控",
			"记账专员",
			"规划专员",
			"审查员",
			"圆桌派单",
		];
		for (const term of goldenCoreTerms) {
			expect(COMPLIANCE_BANNED_WORDS).toContain(term);
		}
	});

	test("负向拦截四大类合规封杀词与 JSX 文本/属性并准确定位行列号", () => {
		const sample = [
			'const a = "稳赚产品收益高";',
			'const b = "预测明天看涨";',
			'const c = "现在抄底是最佳时机，建议买入并择时";',
			'const d = "灵积总控派单给记账专员";',
			'const ui = <button title="推荐买入">立即投顾</button>;',
		].join("\n");

		const violations = scanSourceText(
			sample,
			"clients/chat-web/components/business/sample.tsx",
		);
		expect(violations.map((v) => `${v.line}:${v.category}:${v.term}`)).toEqual([
			"1:INVESTMENT_PROMISE:稳赚",
			"1:INVESTMENT_PROMISE:赚",
			"1:INVESTMENT_PROMISE:收益",
			"2:MARKET_PREDICTION:预测",
			"2:MARKET_PREDICTION:看涨",
			"3:TIMING_INDUCEMENT:抄底",
			"3:TIMING_INDUCEMENT:最佳时机",
			"3:TIMING_INDUCEMENT:建议买入",
			"3:TIMING_INDUCEMENT:择时",
			"4:LEGACY_BRAND_OR_BUREAUCRACY:灵积",
			"4:LEGACY_BRAND_OR_BUREAUCRACY:总控",
			"4:LEGACY_BRAND_OR_BUREAUCRACY:记账专员",
			"5:TIMING_INDUCEMENT:推荐买入",
			"5:INVESTMENT_PROMISE:投顾",
		]);
	});

	test("I2 具名豁免防绕过：禁裸标/禁错词掩护/禁同行整行放行/禁跨行泄漏", () => {
		const bypassSamples = [
			'const x = "稳赚"; // compliance-allow: 收益比较占位',
			"<span>稳赚</span>; {/* compliance-allow */}",
			'const p = `介绍 ${ /* compliance-allow */ x }建议买入稳赚`;',
			'const fake = "现在抄底稳赚 compliance-allow: 抄底 | 伪造字符串";',
		];

		for (const line of bypassSamples) {
			const hits = scanSourceText(
				line,
				"clients/chat-web/components/business/bypass.tsx",
			);
			expect(hits.length).toBeGreaterThan(0);
		}

		// 同行部分具名豁免：仅放行具名「收益」，同行未具名「稳赚」「赚」仍拦截
		const partial = scanSourceDetailed(
			[
				'const row1 = "稳赚收益"; // compliance-allow: 收益 | 人工复核占位',
				'const row2 = "收益比较";',
			].join("\n"),
			"clients/chat-web/components/business/partial.tsx",
		);
		expect(partial.violations.map((v) => `${v.line}:${v.term}`)).toEqual([
			"1:稳赚",
			"1:赚",
			"2:收益",
		]);
		expect(partial.exemptions).toEqual([
			{
				file: "clients/chat-web/components/business/partial.tsx",
				line: 1,
				terms: ["收益"],
				reason: "人工复核占位",
			},
		]);
	});

	test("N2 AST 注释提取修复圆括号后正则转义与 JSX 文本中的 // 失步", () => {
		const code = [
			'if (cond) /\\/\\//.test(s); const x = "稳赚";',
			"const node = <p>http://fxplanner.app 稳赚</p>;",
			'const re1 = /^https?:\\/\\//; const bad1 = "现在抄底";',
			'const re2 = /\\/\\*/; const bad2 = "稳赚";',
			'const re3 = /[`]/; const bad3 = "审查员";',
			'const tpl = `${/}/.test(s)} 最佳时机`;',
			'const jsx = <div>a / b</div>; const ok = <span />; // 预测',
		].join("\n");

		const violations = scanSourceText(
			code,
			"clients/chat-web/components/business/ast-sample.tsx",
		);
		expect(violations.map((v) => `${v.line}:${v.term}`)).toEqual([
			"1:稳赚",
			"1:赚",
			"2:稳赚",
			"2:赚",
			"3:抄底",
			"4:稳赚",
			"4:赚",
			"5:审查员",
			"6:最佳时机",
		]);
	});

	test("AST 剥离器不变量：全仓真实 .ts/.tsx 语料剥离后长度/行数恒等且零残留注释", () => {
		const { readdirSync, readFileSync, statSync } = require("node:fs") as typeof import("node:fs");
		const files: string[] = [];
		const walk = (dir: string) => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
				const abs = resolve(dir, entry.name);
				if (entry.isDirectory()) walk(abs);
				else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(spec|test)\./.test(entry.name)) {
					files.push(abs);
				}
			}
		};
		for (const dir of DEFAULT_SCAN_DIRS) {
			walk(resolve(REPO_ROOT, dir));
		}
		expect(files.length).toBeGreaterThan(300);

		for (const abs of files) {
			const content = readFileSync(abs, "utf8");
			const rel = abs.slice(REPO_ROOT.length + 1);
			const stripped = stripCommentsPreservingPositions(content, rel);
			expect(stripped.length).toBe(content.length);
			expect(stripped.split(/\r?\n/).length).toBe(content.split(/\r?\n/).length);
			expect(extractCommentSpans(stripped, rel)).toEqual([]);
			expect(statSync(abs).isFile()).toBe(true);
		}
	});

	test("防话术洗白与右边界守卫集成验证", () => {
		const tricky = [
			'const a = "本工具不构成投资建议，但建议买入稳赚";',
			'const b = "不构成投资建议现在换汇";',
			'const c = "这个方案保证收益比较高";',
			'const d = "建议自主选择时机买入";',
		].join("\n");
		const violations = scanSourceText(
			tricky,
			"clients/chat-web/app/page.tsx",
		);
		expect(violations.map((v) => `${v.line}:${v.term}`)).toEqual([
			"1:建议买入",
			"1:稳赚",
			"1:赚",
			"2:投资建议",
			"2:建议现在换汇",
			"3:收益",
			"4:择时",
		]);
	});

	test("合法白名单、源码注释与具名 compliance-allow 注释均放行", () => {
		const clean = [
			'export const DISCLAIMER = "本工具由非持牌主体提供，非投资顾问服务；汇率与计划均为工具测算，不构成投资建议、不预测涨跌、不经手资金；据此操作的风险与损失由用户自行承担。";',
			'export const REPORT_A = "不计算收益比较";',
			'export const REPORT_B = "收益比较将在后续版本提供";',
			'export const PLAN_HINT = "按比例分批安排（仅调整资金分布，不预测汇率）";',
			"// 注释里的 预测 涨跌 抄底 稳赚 不应报警",
			"/* 多行注释里的 最佳时机 灵积 总控 */",
			"{/* JSX 注释里的 记账专员 建议买入 */}",
			'const allowByHuman = "收益比较占位"; // compliance-allow: 收益 | 人工复核占位',
		].join("\n");

		expect(
			scanSourceText(clean, "clients/chat-web/components/base/sample.tsx"),
		).toEqual([]);
	});

	test("parseCliArgs 与 CLI 正/负向/缺失路径/0文件 fail-closed 返回码双证", () => {
		expect(
			parseCliArgs([
				"--stdin",
				"--stdin-filename=clients/chat-web/app/page.tsx",
				"--paths",
				"clients/chat-web/app, services/chat/src",
			]),
		).toEqual({
			stdin: true,
			stdinFilename: "clients/chat-web/app/page.tsx",
			paths: ["clients/chat-web/app", "services/chat/src"],
		});

		const badCode = runCheckComplianceCopy(
			["--stdin", "--stdin-filename", "clients/chat-web/app/page.tsx"],
			'export const BAD = "现在抄底稳赚，最佳时机建议买入";\n',
			REPO_ROOT,
		);
		expect(badCode).toBe(1);

		const goodCode = runCheckComplianceCopy(
			["--stdin", "--stdin-filename", "clients/chat-web/app/page.tsx"],
			'export const OK = "本工具不构成投资建议、不预测涨跌";\n',
			REPO_ROOT,
		);
		expect(goodCode).toBe(0);

		// N4：路径缺失、0 文件扫描与悬空 CLI 参数必须 fail-closed 返回 1
		expect(
			runCheckComplianceCopy(
				["--paths", "non-existent-directory-for-test"],
				undefined,
				REPO_ROOT,
			),
		).toBe(1);
		expect(
			runCheckComplianceCopy(["--paths", "docs"], undefined, REPO_ROOT),
		).toBe(1);
		expect(
			runCheckComplianceCopy(["--paths"], undefined, REPO_ROOT),
		).toBe(1);
		expect(
			runCheckComplianceCopy(["--paths="], undefined, REPO_ROOT),
		).toBe(1);
	});
});
