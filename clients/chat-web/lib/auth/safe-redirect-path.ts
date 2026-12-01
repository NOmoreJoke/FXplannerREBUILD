/**
 * redirect 参数白名单校验
 *
 * 仅接受站内绝对路径：以单个 `/` 开头且第二个字符不是 `/`。
 * 拒绝外站与协议跳转（`//evil.com`、`https://evil.com` 等，防开放重定向），
 * 不合法时返回 undefined，由调用方兜底到默认路径。
 */
export function safeRedirectPath(
	value: string | null | undefined,
): string | undefined {
	if (!value) return undefined;
	if (!value.startsWith("/")) return undefined;
	if (value.startsWith("//")) return undefined;
	return value;
}

export type CollabPageContextType = "home" | "account" | "plan" | "report";
export type CollabExplicitIntent = "plan_create" | "plan_adjust" | "ask";

export interface ParsedCollabSearchParams {
	pageContextType: CollabPageContextType | null;
	pageContextId: string | null;
	explicitIntent: CollabExplicitIntent | null;
	returnTo: string | null;
}

const VALID_CTX_TYPES = new Set<CollabPageContextType>([
	"home",
	"account",
	"plan",
	"report",
]);

const VALID_INTENTS = new Set<CollabExplicitIntent>([
	"plan_create",
	"plan_adjust",
	"ask",
]);

const CTX_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DISALLOWED_RETURN_PREFIXES = ["/login", "/register"];

/**
 * 解析知禾协作台 URL 查询参数（?ctx=<type>:<id>&intent=<intent>&return=<path>）。
 * 白名单严格校验，拒绝开放重定向、协议相对路径及非法的页面上下文。
 */
export function parseCollabSearchParams(searchParams: {
	get: (name: string) => string | null;
}): ParsedCollabSearchParams {
	let pageContextType: CollabPageContextType | null = null;
	let pageContextId: string | null = null;

	const rawCtx = searchParams.get("ctx")?.trim();
	if (rawCtx) {
		const colonIdx = rawCtx.indexOf(":");
		if (colonIdx > 0) {
			const maybeType = rawCtx.slice(0, colonIdx) as CollabPageContextType;
			const maybeId = rawCtx.slice(colonIdx + 1);
			if (VALID_CTX_TYPES.has(maybeType) && CTX_ID_PATTERN.test(maybeId)) {
				pageContextType = maybeType;
				pageContextId = maybeId;
			}
		}
	}

	const rawIntent = searchParams.get("intent")?.trim() as
		| CollabExplicitIntent
		| undefined;
	const explicitIntent =
		rawIntent && VALID_INTENTS.has(rawIntent) ? rawIntent : null;

	const rawReturn = searchParams.get("return")?.trim();
	const safeReturn = safeRedirectPath(rawReturn);
	const returnTo =
		safeReturn &&
		!safeReturn.includes("://") &&
		!DISALLOWED_RETURN_PREFIXES.some(
			(prefix) => safeReturn === prefix || safeReturn.startsWith(`${prefix}?`),
		)
			? safeReturn
			: null;

	return {
		pageContextType,
		pageContextId,
		explicitIntent,
		returnTo,
	};
}
