/**
 * redirect 参数白名单校验
 *
 * 仅接受站内相对路径：以单个 `/` 开头且不含反斜杠、控制字符（含 TAB/CR/LF），
 * 并经 WHATWG URL 解析二次核对 origin 未脱离虚拟站内基址（防 `/\evil.com`、
 * `/\t/evil.com` 等开放重定向绕过）。不合法时返回 undefined。
 */
const CONTROL_OR_BACKSLASH_RE = /[\u0000-\u001f\u007f\\]/;

export function safeRedirectPath(
	value: string | null | undefined,
): string | undefined {
	if (!value) return undefined;
	if (CONTROL_OR_BACKSLASH_RE.test(value)) return undefined;
	if (!value.startsWith("/") || value.startsWith("//")) return undefined;
	try {
		const parsed = new URL(value, "https://app.local");
		if (parsed.origin !== "https://app.local") return undefined;
		if (!parsed.pathname.startsWith("/") || parsed.pathname.startsWith("//")) {
			return undefined;
		}
		return `${parsed.pathname}${parsed.search}${parsed.hash}`;
	} catch {
		return undefined;
	}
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

	const rawReturn = searchParams.get("return");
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
