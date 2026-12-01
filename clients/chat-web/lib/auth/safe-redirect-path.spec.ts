import { describe, expect, it } from "vitest";
import { parseCollabSearchParams, safeRedirectPath } from "./safe-redirect-path";

describe("safeRedirectPath（redirect 白名单）", () => {
	it("接受站内绝对路径", () => {
		expect(safeRedirectPath("/home")).toBe("/home");
		expect(safeRedirectPath("/plans/123")).toBe("/plans/123");
		expect(safeRedirectPath("/")).toBe("/");
	});

	it("接受带查询参数的站内路径", () => {
		expect(safeRedirectPath("/plans?tab=done")).toBe("/plans?tab=done");
	});

	it("拒绝协议相对路径、反斜杠与控制字符（开放重定向绕过）", () => {
		expect(safeRedirectPath("//evil.com")).toBeUndefined();
		expect(safeRedirectPath("///evil.com")).toBeUndefined();
		expect(safeRedirectPath("/\\evil.com")).toBeUndefined();
		expect(safeRedirectPath("/\t/evil.com")).toBeUndefined();
		expect(safeRedirectPath("/\n/evil.com")).toBeUndefined();
	});

	it("拒绝绝对外链与协议地址", () => {
		expect(safeRedirectPath("https://evil.com")).toBeUndefined();
		expect(safeRedirectPath("http://evil.com/path")).toBeUndefined();
		expect(safeRedirectPath("javascript:alert(1)")).toBeUndefined();
	});

	it("拒绝相对路径与非 / 开头", () => {
		expect(safeRedirectPath("home")).toBeUndefined();
		expect(safeRedirectPath("../home")).toBeUndefined();
	});

	it("空值返回 undefined", () => {
		expect(safeRedirectPath(null)).toBeUndefined();
		expect(safeRedirectPath(undefined)).toBeUndefined();
		expect(safeRedirectPath("")).toBeUndefined();
	});
});

describe("parseCollabSearchParams（知禾协作台 URL 参数白名单）", () => {
	it("解析合法 ctx、intent 与站内 return 地址", () => {
		const params = new URLSearchParams(
			"ctx=plan:plan_abc123&intent=plan_adjust&return=/plans/plan_abc123",
		);
		expect(parseCollabSearchParams(params)).toEqual({
			pageContextType: "plan",
			pageContextId: "plan_abc123",
			explicitIntent: "plan_adjust",
			returnTo: "/plans/plan_abc123",
		});
	});

	it("拒绝开放重定向、认证路由及非法 ctx/intent", () => {
		const params = new URLSearchParams(
			"ctx=admin:evil/../hack&intent=drop_db&return=//evil.com",
		);
		expect(parseCollabSearchParams(params)).toEqual({
			pageContextType: null,
			pageContextId: null,
			explicitIntent: null,
			returnTo: null,
		});

		expect(
			parseCollabSearchParams(new URLSearchParams("return=/login?next=/chat"))
				.returnTo,
		).toBeNull();
	});
});
