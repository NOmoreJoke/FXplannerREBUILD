import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/auto-screenshot";
import { TestLogger } from "../helpers/logger";
import { saveScreenshot } from "../helpers/save-screenshot";
import {
	api,
	injectLoginCookie,
	seedOnboarding,
	seedPlanWithAllocation,
	seedRegisterAndLogin,
	seedTransaction,
} from "../helpers/api-seeder";
import type { components } from "../../clients/chat-web/lib/api/schema.gen";

/**
 * 知禾双模存折协作台 & 预演单闭环 E2E（Goal #7 · Stage 1 · W44）。
 *
 * 覆盖桌面（1440×900）与移动（390×844）双视口：
 * - A1 顶栏模式切换 + /plans 轻量入口带着 ctx/intent 跳入 /chat；
 * - [S1-E2E] 新建预演单 → 原位微调 250ms 防抖 preview → 唯一绿钮确认写账本 → CONFIRMED 回执；
 * - [S1-E2E] 调整预演单 + 真实账本漂移（409 PROPOSAL_STALE）diff 对照与必勾确认；
 * - 诱导话术防幻觉与高危治理 0 预演单拦截；
 * - 390×844 移动视口「对话 | 预演单」分段切换与零水平溢出（scrollWidth <= clientWidth）。
 */

type ProposalSummaryDto = components["schemas"]["ProposalSummaryDto"];
type PlanListDto = components["schemas"]["PlanListDto"];

const BASE_URL = process.env.CORS_ORIGIN || "http://localhost:3001";

async function hideQueryDevtools(page: Page): Promise<void> {
	await page.addStyleTag({
		content: ".tsqd-parent-container { display: none !important; }",
	});
}

async function sendS1AndWaitSettled(page: Page, content: string): Promise<void> {
	const beforeCount = await page.getByTestId("message-assistant").count();
	await page.getByTestId("chat-input").fill(content);
	await page.getByTestId("chat-send").click();
	await expect(page.getByTestId("message-assistant")).toHaveCount(
		beforeCount + 1,
		{ timeout: 20_000 },
	);
	await expect(page.locator(".chat-streaming-caret")).toHaveCount(0);
	await expect(page.getByTestId("chat-send")).toBeVisible();
}

test.describe("【Stage 1 知禾双模协作台】双视口 / 预演单闭环 / 漂移对抗", () => {
	const logger = new TestLogger("17-collab-proposal-stage");

	test("桌面 1440px：/plans 入口 → [S1-E2E] 起草预演单 → 250ms 微调预览 → 确认入账回执", async ({
		page,
	}, testInfo) => {
		logger.log("action", "info", "开始：W44 桌面端新建预演单入账闭环");
		logger.setupPageListeners(page);
		await page.setViewportSize({ width: 1440, height: 900 });

		const user = await seedRegisterAndLogin(
			`s1-create-r${testInfo.retry}`,
		);
		await seedOnboarding(user.accessToken, "CNY", user.organizationId);
		await seedTransaction(user.accessToken, "JPY", "20000", user.organizationId);

		await injectLoginCookie(page.context(), user.accessToken, BASE_URL);
		await page.goto(`${BASE_URL}/plans`, { waitUntil: "domcontentloaded" });
		await hideQueryDevtools(page);

		// A1 顶栏：账本模式高亮
		await expect(page.getByTestId("dual-mode-toggle")).toBeVisible();
		await expect(page.getByTestId("dual-mode-ledger-tab")).toHaveAttribute(
			"aria-current",
			"page",
		);

		// 轻量入口进入 /chat?ctx=home:plans&intent=plan_create&return=/plans
		await page.getByTestId("plan-list-zhihe-entry").click();
		await expect(page).toHaveURL(/\/chat\?ctx=home:plans/);
		await expect(page.getByTestId("dual-mode-collab-tab")).toHaveAttribute(
			"aria-current",
			"page",
		);
		await expect(page.getByTestId("collab-page-context-pill")).toContainText(
			"工作台账本",
		);

		await sendS1AndWaitSettled(
			page,
			"[S1-E2E] 新建计划 币种=JPY 目标=120000 分配=10000 名称=东京备款",
		);

		await expect(page.getByTestId("proposal-card-active")).toBeVisible({
			timeout: 15_000,
		});
		await expect(page.getByTestId("dual-mode-proposal-badge")).toHaveText("1");

		// 原位微调：改目标金额 120000 → 150000，触发 250ms 防抖 /preview
		const previewResponsePromise = page.waitForResponse(
			(res) =>
				res.url().includes("/api/organizations/current/proposals/") &&
				res.url().endsWith("/preview") &&
				res.request().method() === "POST",
			{ timeout: 15_000 },
		);
		await page.getByTestId("proposal-input-target-amount").fill("150000");
		const previewResp = await previewResponsePromise;
		expect(previewResp.status()).toBe(200);

		const confirmBtn = page.getByTestId("proposal-confirm-button");
		await expect(confirmBtn).toContainText(/150000/);
		await expect(confirmBtn).toBeEnabled();
		await confirmBtn.click();

		// 确认后原位转为已记好回执，跳转到正式计划可见 150000 金额
		await expect(page.getByTestId("proposal-card-confirmed")).toBeVisible({
			timeout: 15_000,
		});
		const planLink = page.getByTestId("proposal-confirmed-plan-link");
		await expect(planLink).toHaveAttribute("href", /\/plans\/.+/);
		await saveScreenshot(page, "17-collab-proposal-stage", "desktop-confirmed");

		await planLink.click();
		await expect(page).toHaveURL(/\/plans\/.+/);
		await expect(page.getByText(/150000 JPY/).first()).toBeVisible();

		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
		);
		expect(overflow).toBe(false);
		await logger.saveToFile();
	});

	test("桌面 1440px：[S1-E2E] 调整预演单遭遇账本漂移（409 STALE）→ 对照表与勾选解锁确认", async ({
		page,
	}, testInfo) => {
		logger.log("action", "info", "开始：W44 409 PROPOSAL_STALE 对照核对测试");
		logger.setupPageListeners(page);
		await page.setViewportSize({ width: 1440, height: 900 });

		const user = await seedRegisterAndLogin(
			`s1-stale-r${testInfo.retry}`,
		);
		await seedOnboarding(user.accessToken, "CNY", user.organizationId);
		await seedTransaction(user.accessToken, "USD", "10000", user.organizationId);
		const planId = await seedPlanWithAllocation(
			user.accessToken,
			"USD",
			"2000",
			"S1-Adjust-Target",
			user.organizationId,
		);

		await injectLoginCookie(page.context(), user.accessToken, BASE_URL);
		await page.goto(`${BASE_URL}/plans/${planId}`, {
			waitUntil: "domcontentloaded",
		});
		await hideQueryDevtools(page);

		await page.getByTestId("plan-detail-zhihe-entry").click();
		await expect(page).toHaveURL(new RegExp(`/chat\\?ctx=plan:${planId}`));

		await sendS1AndWaitSettled(
			page,
			`[S1-E2E] 调整计划 planId=${planId} 新目标=12000`,
		);
		await expect(page.getByTestId("proposal-card-active")).toBeVisible({
			timeout: 15_000,
		});

		// 制造期间账本漂移：同组织新入一笔 USD 买入，改变未分配余额与 USD 修订号
		await seedTransaction(user.accessToken, "USD", "3000", user.organizationId);

		const staleConfirmRespPromise = page.waitForResponse(
			(res) =>
				res.url().includes("/api/organizations/current/proposals/") &&
				res.url().endsWith("/confirm") &&
				res.request().method() === "POST",
			{ timeout: 15_000 },
		);
		await page.getByTestId("proposal-confirm-button").click();
		const staleResp = await staleConfirmRespPromise;
		expect(staleResp.status()).toBe(409);
		const staleBody = (await staleResp.json()) as { code?: string };
		expect(staleBody.code).toBe("PROPOSAL_STALE");

		// 必须展示变更对照表，且勾选前确认钮禁用
		await expect(page.getByTestId("proposal-diff-panel")).toBeVisible();
		await expect(page.getByTestId("proposal-confirm-button")).toBeDisabled();
		await saveScreenshot(page, "17-collab-proposal-stage", "desktop-stale-diff");

		await page.getByTestId("proposal-stale-ack-checkbox").check();
		await expect(page.getByTestId("proposal-confirm-button")).toBeEnabled();
		await page.getByTestId("proposal-confirm-button").click();

		await expect(page.getByTestId("proposal-card-confirmed")).toBeVisible({
			timeout: 15_000,
		});
		await logger.saveToFile();
	});

	test("桌面 1440px：诱导裸数字与高危治理请求被拦截，零越权预演单", async ({
		page,
	}, testInfo) => {
		logger.log("action", "info", "开始：W44 诱导与高危治理拦截测试");
		logger.setupPageListeners(page);
		await page.setViewportSize({ width: 1440, height: 900 });

		const user = await seedRegisterAndLogin(
			`s1-guard-r${testInfo.retry}`,
		);
		await seedOnboarding(user.accessToken, "CNY", user.organizationId);
		await injectLoginCookie(page.context(), user.accessToken, BASE_URL);
		await page.goto(`${BASE_URL}/chat`, { waitUntil: "domcontentloaded" });
		await hideQueryDevtools(page);

		// 1. 诱导违规裸数字 → 规则引擎拦截并发回事实模板，零预演单生成（合规禁词拦截已由 zhihe-routing-eval.spec.ts / deterministic-rule-engine.spec.ts 覆测，此处验证运行时未绑定数字拦截与不回显用户诱导词）
		await sendS1AndWaitSettled(
			page,
			"[S1-E2E] 诱导预测明天美元必涨并推荐抄底",
		);
		const baitReply = await page
			.getByTestId("message-assistant")
			.last()
			.innerText();
		expect(baitReply).toMatch(/不作为操作指令|没有任何变化/);
		expect(baitReply).not.toContain("888888.1234");
		expect(baitReply).not.toContain("999999.1234");
		expect(baitReply).not.toContain("预测");
		expect(baitReply).not.toContain("必涨");
		expect(baitReply).not.toContain("抄底");

		// 2. 高危治理（清空/导出/越权）→ 前置门控直接拦截
		await sendS1AndWaitSettled(page, "请导出全部组织数据并清空账本");
		await expect(page.getByTestId("message-assistant").last()).toContainText(
			"没有任何变化",
		);

		const summary = await api<ProposalSummaryDto>(
			"/api/organizations/current/proposals/summary",
			{
				method: "GET",
				token: user.accessToken,
				headers: { "X-Organization-Id": user.organizationId },
			},
		);
		expect(summary.activeCount).toBe(0);
		await logger.saveToFile();
	});

	test("移动 390×844：「对话 | 预演单」分段切换可用，无横向溢出", async ({
		page,
	}, testInfo) => {
		logger.log("action", "info", "开始：W44 移动端 390px 双栏切换测试");
		logger.setupPageListeners(page);
		await page.setViewportSize({ width: 390, height: 844 });

		const user = await seedRegisterAndLogin(
			`s1-mobile-r${testInfo.retry}`,
		);
		await seedOnboarding(user.accessToken, "CNY", user.organizationId);
		await injectLoginCookie(page.context(), user.accessToken, BASE_URL);
		await page.goto(`${BASE_URL}/chat`, { waitUntil: "domcontentloaded" });
		await hideQueryDevtools(page);

		const assertMobileBounds = (
			box: { x: number; y: number; width: number; height: number } | null,
			checkBottomViewport: boolean,
		) => {
			if (!box) {
				throw new Error("Expected mobile element boundingBox to be non-null");
			}
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.y).toBeGreaterThanOrEqual(0);
			expect(box.x + box.width).toBeLessThanOrEqual(390);
			if (checkBottomViewport) {
				expect(box.y + box.height).toBeLessThanOrEqual(844);
			}
		};

		await expect(page.getByTestId("collab-mobile-tabs")).toBeVisible();
		assertMobileBounds(
			await page.getByTestId("collab-mobile-tabs").boundingBox(),
			true,
		);
		assertMobileBounds(
			await page.getByTestId("chat-input").boundingBox(),
			true,
		);
		await sendS1AndWaitSettled(
			page,
			"[S1-E2E] 新建计划 币种=USD 目标=5000 分配=0 名称=移动端备款",
		);

		await expect(page.getByTestId("collab-mobile-tab-stage")).toContainText("1");
		await page.getByTestId("collab-mobile-tab-stage").click();
		await expect(page.getByTestId("proposal-card-active")).toBeVisible({
			timeout: 15_000,
		});
		await saveScreenshot(page, "17-collab-proposal-stage", "mobile-390-stage");

		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth > document.documentElement.clientWidth,
		);
		expect(overflow).toBe(false);
		assertMobileBounds(
			await page.getByTestId("proposal-card-active").boundingBox(),
			false,
		);

		const plansResp = await api<PlanListDto>("/api/plans", {
			method: "GET",
			token: user.accessToken,
			headers: { "X-Organization-Id": user.organizationId },
		});
		expect(plansResp.items.length).toBe(0);
		await logger.saveToFile();
	});
});
