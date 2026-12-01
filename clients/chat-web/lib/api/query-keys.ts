import type { QueryClient, QueryFilters } from "@tanstack/react-query";
import type {
	CorrectionTargetType,
	PlanListStatus,
	ReportListStatus,
} from "@/lib/api/contract";

/**
 * 集中式 React Query Key 工厂与跨模块失效器（F1-3 / DEBT-06）。
 *
 * - 全前端业务域的 queryKey 唯一事实来源（禁止在页面/组件零散拼装裸数组）；
 * - 保留既有 tuple 结构与顺序，确保存量测试与缓存命中契约无缝兼容；
 * - withOrgScope(orgId, key) 给业务键加组织前缀（ToB 多组织工作台按组织隔离缓存）。
 *
 * 组织感知失效（评审 I-19）：带前缀的键形如 ["org", <id>, ...业务键]，
 * `invalidateQueries({ queryKey: ["plans"] })` 的前缀匹配**命中不了**它。
 * 因此跨模块失效一律走 invalidateBusinessKey：同时命中无前缀键与任意组织的
 * 前缀键，写操作后首页/计划列表/会话列表不再残留陈旧数据。
 */

export const queryKeys = {
	auth: {
		all: ["auth"] as const,
		me: () => ["auth", "me"] as const,
	},
	onboarding: {
		all: ["onboarding"] as const,
		status: () => ["onboarding", "status"] as const,
	},
	home: {
		all: ["home"] as const,
		state: () => ["home", "state"] as const,
		portfolio: () => ["home", "portfolio"] as const,
	},
	accounts: {
		all: ["accounts"] as const,
		list: () => ["accounts", "list"] as const,
		detail: (code: string | null) => ["accounts", "detail", code] as const,
		ledger: (code: string | null) => ["accounts", "ledger", code] as const,
		allocations: (code: string | null) =>
			["accounts", "allocations", code] as const,
		reportDetails: (currenciesKey: string) =>
			["accounts", "report-details", currenciesKey] as const,
	},
	plans: {
		all: ["plans"] as const,
		listStem: ["plans", "list"] as const,
		list: (status?: PlanListStatus) =>
			["plans", "list", status ?? "all"] as const,
		detail: (id: string) => ["plans", "detail", id] as const,
	},
	transactions: {
		all: ["transactions"] as const,
		detail: (id: string | undefined) =>
			["transactions", "detail", id] as const,
	},
	usages: {
		all: ["usages"] as const,
		list: (planId: string) => ["usages", "list", planId] as const,
	},
	corrections: {
		all: ["corrections"] as const,
		list: (
			targetType: CorrectionTargetType,
			targetId: string,
			page: number,
		) => ["corrections", "list", targetType, targetId, page] as const,
	},
	rates: {
		all: ["rates"] as const,
		supported: () => ["rates", "supported"] as const,
		latestStem: ["rates", "latest"] as const,
		latestPair: (base: string | null, target: string) =>
			["rates", "latest", base, target] as const,
		latestGroup: (base: string, targetsKey: string, locked: boolean) =>
			["rates", "latest", base, targetsKey, locked ? "locked" : "live"] as const,
		historyStem: ["rates", "history"] as const,
		history: (base: string, target: string, period: 7 | 30 | 90 | 365) =>
			["rates", "history", base, target, period] as const,
	},
	reminders: {
		all: ["reminders"] as const,
		list: () => ["reminders", "list"] as const,
	},
	settings: {
		all: ["settings"] as const,
		/**
		 * 组织账本设置（GET/PATCH /settings；技术方案 §10.2）：必须经
		 * withOrgScope(orgId, …) 按组织分桶——不同组织的准备偏好/提醒开关各不相同。
		 */
		detail: () => ["settings"] as const,
		/**
		 * 个人展示偏好（GET/PATCH /settings/personal；与组织无关）。
		 * 用独立词根而不是 ["settings", "personal"]：invalidateBusinessKey 是前缀匹配，
		 * 以 "settings" 开头的键会被组织设置的失效连带命中。独立词根保证「失效个人设置
		 * 只命中个人设置」，且切换组织时不清除（不在 UNSCOPED_ORG_DATA_KEYS 内）。
		 */
		personal: () => ["personal-settings"] as const,
	},
	reports: {
		all: ["reports"] as const,
		plans: (status?: ReportListStatus, currencyCode?: string) =>
			["reports", "plans", status ?? "all", currencyCode ?? "all"] as const,
		plan: (planId: string) => ["reports", "plan", planId] as const,
	},
	/**
	 * 数据权利请求双域键（技术方案 §9.1–§9.2；Goal #3B W28）：
	 * - 个人域：不依赖组织（0 组织 / 多组织未选 / 个人注销锁定均可读），键不加组织前缀，
	 *   切换组织时保留——个人进度不因换组织而丢失；
	 * - 组织域：必须经 withOrgScope(orgId, …) 按组织分桶，随组织切换清除。
	 * 两域词根不同，互不构成前缀，失效互不波及。
	 */
	dataRequests: {
		personalStem: ["personal-data-request"] as const,
		personalCurrent: () => ["personal-data-request", "current"] as const,
		organizationCurrent: () =>
			["data-request", "organization", "current"] as const,
		organizationImpact: () =>
			["data-request", "organization", "impact"] as const,
	},
	ai: {
		all: ["ai"] as const,
		conversations: () => ["ai", "conversations"] as const,
		messagesStem: ["ai", "messages"] as const,
		messages: (conversationId: string) =>
			["ai", "messages", conversationId] as const,
		models: () => ["ai", "models"] as const,
	},
	proposals: {
		all: ["proposals"] as const,
		summary: () => ["proposals", "summary"] as const,
		list: (filters?: {
			status?: string;
			conversationId?: string;
			limit?: number;
		}) =>
			[
				"proposals",
				"list",
				filters?.status ?? "all",
				filters?.conversationId ?? "all",
				filters?.limit ?? "default",
			] as const,
		detail: (id: string) => ["proposals", "detail", id] as const,
	},
	// ToB R1 组织域（W20）：组织/成员/邀请/审计
	organizations: {
		all: ["organizations"] as const,
		list: () => ["organizations", "list"] as const,
		/** 详情键词根：匹配任意组织的详情 */
		currentStem: ["organizations", "current"] as const,
		/**
		 * 当前组织详情按组织分桶（评审 I-18）：键不含组织 id 时，切换后重拉期间
		 * 仍会读到上一个组织的 capabilities/建账态。
		 */
		current: (organizationId: string) =>
			["organizations", "current", organizationId] as const,
	},
	members: {
		all: ["members"] as const,
		list: () => ["members", "list"] as const,
	},
	invitations: {
		all: ["invitations"] as const,
		list: () => ["invitations", "list"] as const,
	},
	auditLogs: {
		all: ["audit-logs"] as const,
		list: () => ["audit-logs", "list"] as const,
	},
	/** 受邀摘要（个人端点，按 token 分桶；对抗审 R1 [Nit]：入工厂禁裸拼） */
	organizationInvitation: {
		summary: (token: string) =>
			["organization-invitation", token] as const,
	},
} as const;

type QueryKey = readonly unknown[];
type QueryPredicate = NonNullable<QueryFilters["predicate"]>;

/** withOrgScope 的前缀锚点：["org", organizationId, ...业务键] */
const ORG_SCOPE_ANCHOR = "org";

/** ToB 组织上下文作用域封装：未传 orgId 时保持个人工作区原 Key */
export function withOrgScope<TKey extends readonly unknown[]>(
	orgId: string | null | undefined,
	key: TKey,
): readonly unknown[] {
	return orgId ? [ORG_SCOPE_ANCHOR, orgId, ...key] : key;
}

/** 前缀匹配（与 invalidateQueries({ queryKey }) 的 partial 语义一致） */
function hasKeyPrefix(queryKey: QueryKey, key: QueryKey): boolean {
	if (queryKey.length < key.length) return false;
	return key.every((part, index) => part === queryKey[index]);
}

/** 是否为带组织前缀的键（["org", <id>, ...]） */
export function isOrgScopedKey(queryKey: QueryKey): boolean {
	return (
		queryKey[0] === ORG_SCOPE_ANCHOR && typeof queryKey[1] === "string"
	);
}

/**
 * 业务键的「全形态」匹配：无前缀键本身，或任意组织前缀下的同一业务键。
 * 评审 I-19：此前跨模块失效只用无前缀键，带前缀的首页/计划/会话缓存从不被失效。
 */
export function matchesBusinessKey(
	queryKey: QueryKey,
	key: QueryKey,
): boolean {
	if (hasKeyPrefix(queryKey, key)) return true;
	return isOrgScopedKey(queryKey) && hasKeyPrefix(queryKey.slice(2), key);
}

/** 失效某业务键的全部形态（无前缀 + 任意组织前缀） */
export function invalidateBusinessKey(
	queryClient: QueryClient,
	key: QueryKey,
): void {
	const predicate: QueryPredicate = (query) =>
		matchesBusinessKey(query.queryKey, key);
	void queryClient.invalidateQueries({ predicate });
}

/**
 * 首次建账完成后统一失效缓存，确保首页、顶栏铃铛、设置与账户立即反映已建账态。
 *
 * 组织域必须一并失效：首页分流（useHomeState 的 needsOnboarding）读的是组织详情缓存的
 * onboardingCompleted，键形 ["organizations", "current", <id>] 不带 org 前缀，
 * invalidateBusinessKey 的业务键匹配覆盖不到——漏掉它，首页在 staleTime 窗口内读到
 * 旧的「未建账」详情会立刻 replace 回 /onboarding。
 */
export function invalidateAfterOnboarding(queryClient: QueryClient): void {
	invalidateBusinessKey(queryClient, queryKeys.onboarding.status());
	invalidateBusinessKey(queryClient, queryKeys.home.state());
	invalidateBusinessKey(queryClient, queryKeys.home.portfolio());
	invalidateBusinessKey(queryClient, queryKeys.settings.all);
	invalidateBusinessKey(queryClient, queryKeys.reminders.all);
	invalidateBusinessKey(queryClient, queryKeys.accounts.all);
	void queryClient.invalidateQueries({ queryKey: queryKeys.organizations.all });
}

/**
 * 建账 / 补录后导航回首页前调用：回读组织域查询（详情 + 列表）并等到 refetch 结束。
 *
 * 首页分流读的是组织详情缓存的 onboardingCompleted。invalidateAfterOnboarding 只标失效
 * 不等待——不等就跳，/home 会读到旧的「未建账」详情而立刻 replace 回向导页。
 *
 * 回读失败（refetch 报错，或 invalidateQueries 意外抛错）时把组织域查询整体移除再放行：
 * 缓存里不留旧的「未建账」详情，/home 重新拉取（闸门先 loading、再按新结果分流），
 * 而不是拿旧数据分流回向导页，在两页之间来回跳。失败不上抛：导航照常，由首页自身处理。
 */
export async function refreshOrganizationDetails(
	queryClient: QueryClient,
): Promise<void> {
	let refreshFailed = false;
	try {
		await queryClient.invalidateQueries({
			queryKey: queryKeys.organizations.all,
		});
	} catch {
		// invalidateQueries 会吞掉 refetch 错误，能抛到这里只可能是意外异常：与回读失败同样处理
		refreshFailed = true;
	}
	const organizationQueries = queryClient
		.getQueryCache()
		.findAll({ queryKey: queryKeys.organizations.all });
	if (
		refreshFailed ||
		organizationQueries.some((query) => query.state.status === "error")
	) {
		queryClient.removeQueries({ queryKey: queryKeys.organizations.all });
	}
}

/**
 * 账本/计划/使用写操作成功后集中失效联动域缓存（账户、计划、使用、报告、首页、提醒），
 * 防止页面切回时读到 stale 余额或未更新的成本报告。
 */
export function invalidateAfterLedgerMutation(
	queryClient: QueryClient,
	options?: { planId?: string },
): void {
	invalidateBusinessKey(queryClient, queryKeys.accounts.all);
	invalidateBusinessKey(queryClient, queryKeys.plans.all);
	invalidateBusinessKey(queryClient, queryKeys.usages.all);
	if (options?.planId) {
		invalidateBusinessKey(queryClient, queryKeys.plans.detail(options.planId));
		invalidateBusinessKey(queryClient, queryKeys.usages.list(options.planId));
	}
	invalidateBusinessKey(queryClient, queryKeys.reports.all);
	invalidateBusinessKey(queryClient, queryKeys.home.state());
	invalidateBusinessKey(queryClient, queryKeys.home.portfolio());
	invalidateBusinessKey(queryClient, queryKeys.reminders.all);
}

/** 仅失效预演单汇总/列表/详情缓存（生成、微调、收起、批量清理、重算后调用） */
export function invalidateProposalQueries(queryClient: QueryClient): void {
	invalidateBusinessKey(queryClient, queryKeys.proposals.all);
}

/** 预演单确认入账后集中失效：预演单域 + 账本联动域（计划/账户/首页/报告/提醒） */
export function invalidateAfterProposalCommit(
	queryClient: QueryClient,
	options?: { planId?: string },
): void {
	invalidateProposalQueries(queryClient);
	invalidateAfterLedgerMutation(queryClient, options);
}

/**
 * 数据权利请求提交/撤回后统一失效（个人域 + 组织域）：
 * - 个人域：按精确键失效（不经 invalidateBusinessKey 的前缀匹配，不波及组织域）；
 * - 组织域：当前请求与清空影响快照的全形态（无前缀 + 任意组织前缀）；
 * - 当前组织详情：组织锁摘要（dataRequestLock）随请求状态变化，回读后各页面的
 *   锁门控（设置/提醒/首页）才会切换。
 */
export function invalidateAfterDataRequestMutation(
	queryClient: QueryClient,
): void {
	void queryClient.invalidateQueries({
		queryKey: queryKeys.dataRequests.personalCurrent(),
	});
	invalidateBusinessKey(
		queryClient,
		queryKeys.dataRequests.organizationCurrent(),
	);
	invalidateBusinessKey(
		queryClient,
		queryKeys.dataRequests.organizationImpact(),
	);
	invalidateBusinessKey(queryClient, queryKeys.organizations.currentStem);
}

/**
 * 随当前组织变化、但仍以**无前缀**形态缓存的键（评审 R2-I07 起业务查询已逐个迁到
 * withOrgScope；此处保留给按设计不加前缀的域与迁移前的残留形态），切换时必须显式移除。
 * 不在此列（与组织无关、切换时保留）：个人展示偏好（settings.personal）与个人域数据
 * 请求（dataRequests.personal*）——后者此前按无前缀形态随组织上下文请求，W28 双域拆分后
 * 走不带组织头的个人端点，切组织不得丢个人进度；组织域请求键已带组织前缀，由
 * isOrgScopedKey 统一清除。
 */
const UNSCOPED_ORG_DATA_KEYS: readonly QueryKey[] = [
	queryKeys.home.all,
	queryKeys.accounts.all,
	queryKeys.plans.all,
	queryKeys.transactions.all,
	queryKeys.usages.all,
	queryKeys.corrections.all,
	queryKeys.reminders.all,
	queryKeys.settings.all,
	queryKeys.reports.all,
	queryKeys.ai.conversations(),
	queryKeys.ai.messagesStem,
	queryKeys.proposals.all,
	queryKeys.members.all,
	queryKeys.invitations.all,
	queryKeys.auditLogs.all,
	queryKeys.organizations.currentStem,
	// 建账状态自 ToB R1 起按组织解析（组织偏好决定是否已建账），不再是公共缓存
	queryKeys.onboarding.all,
];

/**
 * 组织切换缓存清理（ToB R1 W20；需求 15.1.4「无缓存串数据」）：
 * 1. 先 cancelQueries 中止全部在途的组织数据请求（防迟到响应回写新组织页面）；
 * 2. 再 removeQueries 清除：**任意组织**的带前缀缓存（旧组织数据不留存内存，
 *    切回时重新拉取）+ 随组织变化的无前缀键 + 组织详情；
 * 3. 公共缓存保留（汇率、币种/模型白名单、认证、组织列表——与当前组织无关）。
 *
 * 边界（评审 R2-I07）：removeQueries 只是把查询移出缓存，**不会通知仍挂载的
 * QueryObserver**。未订阅组织 store 的组件不会因此重渲染，其观察者继续绑在已移除
 * 的旧查询上——页面停在旧组织数据且零请求发往新组织。所以本函数不能单独保证
 * 切换后页面刷新：受保护区的业务子树由 OrganizationScopeBoundary 按组织 key 重新
 * 挂载（app/(protected)/layout.tsx），二者缺一不可。
 */
export function clearOrganizationScopedQueries(queryClient: QueryClient): void {
	const isOrganizationData: QueryPredicate = (query) =>
		isOrgScopedKey(query.queryKey) ||
		UNSCOPED_ORG_DATA_KEYS.some((key) => hasKeyPrefix(query.queryKey, key));
	void queryClient.cancelQueries({ predicate: isOrganizationData });
	queryClient.removeQueries({ predicate: isOrganizationData });
}
