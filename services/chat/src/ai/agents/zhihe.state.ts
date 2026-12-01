import { Annotation } from "@langchain/langgraph";
import type { ActorContext } from "../../authorization/authorization.types";
import type { ProposalViewDto } from "../../proposal/dto/proposal.dto";
import type { AiPlanDraftDto } from "../dto/ai.dto";

/**
 * 知禾多智能体 LangGraph 状态定义（Stage 1 · W42；agent-设计规格.md §2.2）。
 */

export type SpecialistId = "market" | "ledger" | "plan" | "explainer";
export type PageContextType = "home" | "account" | "plan" | "report";
export type ExplicitIntent = "plan_create" | "plan_adjust" | "ask";

export interface ResolvedSlot {
	/** 规范槽位键，如 acct.USD.unallocated / rate.CNY.USD.latest / plan.p1.target */
	key: string;
	/** 原始精确数值字符串或日期 ISO（禁止使用模糊浮点结果） */
	value: string;
	/** 规范展示串，例如 "1,200,000 JPY" 或 "7.1850" */
	display: string;
	/** 币种或量纲，如 "USD" / "CNY/USD" / "ISO_DATE" / "COUNT" */
	unit: string;
	/** 工具来源标识，如 get_account_summary / query_exchange_rate */
	source: string;
	/** 数据观测或查询时间（UTC ISO） */
	asOf: string;
	/** 所属币种当刻 LedgerRevision（公共汇率或无涉币种时为 null） */
	baseRevision: string | null;
}

export interface StageSignalPayload {
	state: "limit" | "noperm" | "onboarding_required" | "org_tools_disabled";
	code: string;
	message: string;
	meta?: Record<string, unknown>;
}

export interface RuleViolation {
	type: "COMPLIANCE_TERM" | "UNKNOWN_SLOT" | "UNBOUND_NUMBER" | "BUREAUCRACY_TERM";
	detail: string;
	term?: string;
	token?: string;
}

export interface SpecialistFinding {
	specialist: SpecialistId;
	toolName: string;
	ok: boolean;
	errorCode?: string;
	rawJson: Record<string, unknown>;
}

export interface ZhiheStepEvent {
	step: 1 | 2 | 3;
	label: string;
	state: "running" | "done";
}

export interface ZhiheVerificationPayload {
	layer: "deterministic_rule";
	fallbackUsed: boolean;
}

export interface PageContextSummary {
	type: PageContextType;
	id: string;
	/** 后端按 orgId 实时鉴权加载的最小只读摘要；用户输入文本字段均带 untrusted* 标记 */
	loadedSummary: Record<string, unknown> | null;
}

export interface ActiveProposalSummary {
	id: string;
	kind: string;
	status: string;
	currencyCode: string;
	targetAmount: string;
	supersedeKey: string | null;
	updatedAt: string;
	/** 最近预演单标准化输入快照（同会话连续追问微调继承参数，永不暴露未授权用户字段） */
	inputPayload?: Record<string, unknown>;
}

export interface ZhiheHistoryMessage {
	role: "user" | "assistant";
	content: string;
	createdAt: string;
	hasFrozenSlots: boolean;
}

export type ShortCircuitReason =
	| null
	| "HIGH_RISK_GOVERNANCE"
	| "LOCKED_OR_DISABLED"
	| "PERMISSION_DENIED"
	| "LIMIT_EXCEEDED";

export interface ZhiheGraphState {
	// ── 不可变请求与身份上下文（外部注入，图内严禁覆盖） ──
	actor: ActorContext;
	conversationId: string;
	agentRunId: string;
	requestId: string | null;
	memberCount: number;
	baseCurrency: string | null;
	prepPreference: string | null;
	onboardingCompleted: boolean;
	orgToolsEnabled: boolean;

	// ── 页面锚点与会话工作记忆 ──
	pageContext: PageContextSummary | null;
	explicitIntent: ExplicitIntent | null;
	activeProposalsSummary: ActiveProposalSummary[];

	// ── 对话输入（经窗口与预算裁剪） ──
	historyMessages: ZhiheHistoryMessage[];
	userContent: string;

	// ── 编排路由与执行态 ──
	routedSpecialists: SpecialistId[];
	executionMode: "parallel" | "sequential";
	shortCircuitReason: ShortCircuitReason;
	stageSignal: StageSignalPayload | null;

	// ── 确定性事实与提案产出 ──
	slotRegistry: Record<string, ResolvedSlot>;
	specialistFindings: SpecialistFinding[];
	createdProposal: ProposalViewDto | null;
	/** 向后兼容既有 `draft` 帧与 ai_messages.plan_draft 的字段 */
	legacyDraft: AiPlanDraftDto | null;

	// ── 合成与合规门禁态 ──
	draftReply: string;
	rewriteCount: number;
	ruleViolations: RuleViolation[];
	finalReply: string;
	renderedSlots: Record<string, ResolvedSlot>;
	usedFactualFallback: boolean;
	verificationLayer: "deterministic_rule";
}

export const ZhiheGraphAnnotation = Annotation.Root({
	actor: Annotation<ActorContext>(),
	conversationId: Annotation<string>(),
	agentRunId: Annotation<string>(),
	requestId: Annotation<string | null>(),
	memberCount: Annotation<number>(),
	baseCurrency: Annotation<string | null>(),
	prepPreference: Annotation<string | null>(),
	onboardingCompleted: Annotation<boolean>(),
	orgToolsEnabled: Annotation<boolean>(),
	pageContext: Annotation<PageContextSummary | null>(),
	explicitIntent: Annotation<ExplicitIntent | null>(),
	activeProposalsSummary: Annotation<ActiveProposalSummary[]>(),
	historyMessages: Annotation<ZhiheHistoryMessage[]>(),
	userContent: Annotation<string>(),
	routedSpecialists: Annotation<SpecialistId[]>({
		reducer: (_prev, next) => next,
		default: () => [],
	}),
	executionMode: Annotation<"parallel" | "sequential">({
		reducer: (_prev, next) => next,
		default: () => "sequential",
	}),
	shortCircuitReason: Annotation<ShortCircuitReason>({
		reducer: (_prev, next) => next,
		default: () => null,
	}),
	stageSignal: Annotation<StageSignalPayload | null>({
		reducer: (_prev, next) => next,
		default: () => null,
	}),
	slotRegistry: Annotation<Record<string, ResolvedSlot>>({
		reducer: (prev, next) => ({ ...prev, ...next }),
		default: () => ({}),
	}),
	specialistFindings: Annotation<SpecialistFinding[]>({
		reducer: (prev, next) => [...prev, ...next],
		default: () => [],
	}),
	createdProposal: Annotation<ProposalViewDto | null>({
		reducer: (_prev, next) => next,
		default: () => null,
	}),
	legacyDraft: Annotation<AiPlanDraftDto | null>({
		reducer: (_prev, next) => next,
		default: () => null,
	}),
	draftReply: Annotation<string>({
		reducer: (_prev, next) => next,
		default: () => "",
	}),
	rewriteCount: Annotation<number>({
		reducer: (_prev, next) => next,
		default: () => 0,
	}),
	ruleViolations: Annotation<RuleViolation[]>({
		reducer: (_prev, next) => next,
		default: () => [],
	}),
	finalReply: Annotation<string>({
		reducer: (_prev, next) => next,
		default: () => "",
	}),
	renderedSlots: Annotation<Record<string, ResolvedSlot>>({
		reducer: (_prev, next) => next,
		default: () => ({}),
	}),
	usedFactualFallback: Annotation<boolean>({
		reducer: (_prev, next) => next,
		default: () => false,
	}),
	verificationLayer: Annotation<"deterministic_rule">({
		reducer: (_prev, next) => next,
		default: () => "deterministic_rule",
	}),
});
