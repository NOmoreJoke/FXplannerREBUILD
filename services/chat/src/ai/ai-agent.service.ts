import { setTimeout as delay } from "node:timers/promises";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { AccountService } from "../account/account.service";
import { AuditService } from "../audit/audit.service";
import type { ActorContext } from "../authorization/authorization.types";
import {
	ORGANIZATION_LOCK_RESOLVER,
	type OrganizationLockResolver,
} from "../authorization/guards/organization-lock.guard";
import { resolveOrganizationPreferences } from "../organization/organization-preferences";
import { PlanService } from "../plan/plan.service";
import { PrismaService } from "../prisma/prisma.service";
import type { ProposalViewDto } from "../proposal/dto/proposal.dto";
import { ProposalService } from "../proposal/proposal.service";
import { RateService } from "../rate/rate.service";
import { ReminderService } from "../reminder/reminder.service";
import { ReportService } from "../report/report.service";
import {
	createProposePlanAdjustTool,
	createProposePlanCreateTool,
} from "./agents/propose-plan-tools";
import {
	createToolCallbackHub,
	runZhiheGraph,
	type SpecialistToolMap,
	type WorkspaceAnchorPayload,
} from "./agents/zhihe-graph";
import type {
	ActiveProposalSummary,
	ExplicitIntent,
	PageContextSummary,
	PageContextType,
	ResolvedSlot,
	StageSignalPayload,
	ZhiheHistoryMessage,
	ZhiheVerificationPayload,
} from "./agents/zhihe.state";
import type { AiPlanDraftDto } from "./dto/ai.dto";
import { AI_RUNTIME_CONFIG, type AiRuntimeConfig } from "./llm/ai-runtime-config";
import {
	AI_LLM_FACTORY,
	type AiLlmFactory,
	E2E_FAKE_REPLY,
} from "./llm/llm-factory";
import { createAccountSummaryTool } from "./tools/account-summary-tool";
import { createDraftPlanTool } from "./tools/draft-plan-tool";
import { createPlanCostTool } from "./tools/plan-cost-tool";
import { createPlanExposureTool } from "./tools/plan-exposure-tool";
import { createRateTool } from "./tools/rate-tool";
import { createToolGuardRunner } from "./tools/tool-guard";
import { createUpcomingActionsTool } from "./tools/upcoming-actions-tool";

/** 组装进 agent 的历史消息（DB 行的内存形态） */
export interface AiHistoryMessage {
	role: string;
	content: string;
	createdAt?: string;
	hasFrozenSlots?: boolean;
}

export type AgentFrame =
	| { type: "step"; step: 1 | 2 | 3; label: string; state: "running" | "done" }
	| { type: "tool"; name: string; state: "start" | "end" }
	| { type: "draft"; draft: AiPlanDraftDto }
	| { type: "proposal"; proposal: ProposalViewDto }
	| { type: "stage_signal"; signal: StageSignalPayload }
	| { type: "verification"; verification: ZhiheVerificationPayload }
	| { type: "token"; delta: string }
	| {
			type: "done";
			content: string;
			usage: { inputTokens: number; outputTokens: number };
			/** 本条回复实际使用的白名单 key（服务端 resolve 权威值，ai-model-whitelist §4.2） */
			model: string;
			/** 本轮由 draft_fx_plan 或兼容模式生成的未保存计划草稿（无草稿为 null） */
			planDraft?: AiPlanDraftDto | null;
			/** 永久冻结的确定性事实槽位（W42） */
			resolvedSlots?: Record<string, ResolvedSlot>;
			/** 本轮生成并关联的 AgentProposal ID */
			createdProposalId?: string | null;
	  };

export interface StreamReplyParams {
	actor: ActorContext;
	conversationId: string;
	agentRunId: string;
	requestId: string | null;
	history: AiHistoryMessage[];
	userContent: string;
	signal: AbortSignal;
	/** 白名单 key（prepareChat 已 resolve，工厂内兜底再查一次） */
	modelKey: string;
	pageContextType?: PageContextType;
	pageContextId?: string;
	explicitIntent?: ExplicitIntent;
}

const STREAM_TOKEN_SLICE_SIZE = 8;

/**
 * 知禾多智能体编排服务（W42 升级，agent-设计规格.md §2–§6）：
 * - 先在门控前仅读取轻量 memberCount，门控放行后再按需加载偏好、页面锚与活跃提案（Nit-1）；
 * - ActiveProposalSummary 严格限 6 个非自由文本安全字段（I-4），杜绝自由文本无标志进上下文；
 * - 通过 LangGraph ZhiheGraph 执行 PreDispatchGate → IntentRouter → Specialist → Synthesizer → RuleEngine；
 * - 遵循 D-A1「进度实时流式 + 正文先检后吐」，全部工具仍经 tool-guard 实时校验与写 AuditLog。
 */
@Injectable()
export class AiAgentService {
	private readonly logger = new Logger(AiAgentService.name);

	constructor(
		@Inject(AI_LLM_FACTORY) private readonly llmFactory: AiLlmFactory,
		@Inject(AI_RUNTIME_CONFIG) private readonly config: AiRuntimeConfig,
		@Inject(PrismaService) private readonly prisma: PrismaService,
		@Inject(AuditService) private readonly auditService: AuditService,
		@Inject(ORGANIZATION_LOCK_RESOLVER)
		private readonly lockResolver: OrganizationLockResolver,
		@Inject(RateService) private readonly rateService: RateService,
		@Inject(AccountService) private readonly accountService: AccountService,
		@Inject(PlanService) private readonly planService: PlanService,
		@Inject(ReportService) private readonly reportService: ReportService,
		@Inject(ReminderService) private readonly reminderService: ReminderService,
		@Inject(ProposalService) private readonly proposalService: ProposalService,
	) {}

	private async loadWorkspaceAnchors(
		params: StreamReplyParams,
	): Promise<WorkspaceAnchorPayload> {
		let preferences = null;
		try {
			preferences = await resolveOrganizationPreferences(
				this.prisma,
				params.actor.organizationId,
			);
		} catch (error) {
			this.logger.warn(
				`加载组织偏好失败 org=${params.actor.organizationId}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		let pageContext: PageContextSummary | null = null;
		if (params.pageContextType && params.pageContextId?.trim()) {
			const safeId = params.pageContextId.trim();
			let loadedSummary: Record<string, unknown> | null = null;
			try {
				if (params.pageContextType === "plan") {
					const detail = await this.planService.getDetail(params.actor, safeId);
					loadedSummary = {
						id: detail.id,
						untrustedPlanName: detail.name,
						status: detail.status,
						targetCurrency: detail.targetCurrency,
						targetAmount: detail.targetAmount,
						allocatedAmount: detail.allocatedAmount,
						gap: detail.gap,
						expectUseDate: detail.expectUseDate,
						prepLeadDays: detail.prepLeadDays,
						pacePreference: detail.pacePreference,
					};
				} else if (params.pageContextType === "account") {
					const detail = await this.accountService.detail(
						params.actor,
						safeId.toUpperCase(),
					);
					loadedSummary = {
						currencyCode: detail.currencyCode,
						balance: detail.balance,
						allocatedAmount: detail.allocatedAmount,
						unallocatedAmount: detail.unallocatedAmount,
					};
				} else if (params.pageContextType === "report") {
					const report = await this.reportService.detail(params.actor, safeId);
					loadedSummary = {
						planId: report.plan.id,
						untrustedPlanName: report.plan.name,
						currencyCode: report.plan.currencyCode,
						usedQuantity: report.plan.usedQuantity,
						hasUnknownFee: report.cost.hasUnknownFee,
					};
				}
			} catch {
				// 跨组织/无权/不存在静默丢弃锚点（§3.1 Layer 3 纪律，绝不报错泄露）
				loadedSummary = null;
			}
			if (loadedSummary) {
				pageContext = {
					type: params.pageContextType,
					id: safeId,
					loadedSummary,
				};
			}
		}

		let activeProposalsSummary: ActiveProposalSummary[] = [];
		try {
			const list = await this.proposalService.list(params.actor, {
				conversationId: params.conversationId,
				limit: 10,
			});
			activeProposalsSummary = list.items
				.filter((item) => item.status === "PENDING" || item.status === "STALE")
				.slice(0, 3)
				.map((item) => {
					const payloadRec = item.inputPayload as Record<string, unknown>;
					const previewRec = item.previewSnapshot as Record<string, unknown>;
					const nestedPlan =
						typeof previewRec.plan === "object" && previewRec.plan !== null
							? (previewRec.plan as Record<string, unknown>)
							: null;
					return {
						id: item.id,
						kind: item.kind,
						status: item.status,
						currencyCode: String(
							nestedPlan?.targetCurrency ??
								previewRec.targetCurrency ??
								payloadRec.targetCurrency ??
								"",
						),
						targetAmount: String(
							payloadRec.targetAmount ?? payloadRec.newTargetAmount ?? "",
						),
						supersedeKey: item.supersedeKey ?? null,
						updatedAt: item.createdAt,
					};
				});
		} catch (error) {
			this.logger.warn(
				`加载会话活跃提案摘要失败 conv=${params.conversationId}: ${error instanceof Error ? error.message : String(error)}`,
			);
			activeProposalsSummary = [];
		}

		return {
			baseCurrency: preferences?.baseCurrency ?? null,
			prepPreference: preferences?.prepPreference ?? null,
			onboardingCompleted: preferences !== null,
			pageContext,
			activeProposalsSummary,
		};
	}

	async *streamReply(
		params: StreamReplyParams,
	): AsyncGenerator<AgentFrame, void, undefined> {
		const llm = this.llmFactory(params.modelKey);
		const guard = createToolGuardRunner(
			{
				prisma: this.prisma,
				auditService: this.auditService,
				lockResolver: this.lockResolver,
				orgToolsEnabled: this.config.orgToolsEnabled,
				logger: this.logger,
			},
			{
				actor: params.actor,
				conversationId: params.conversationId,
				agentRunId: params.agentRunId,
				requestId: params.requestId,
			},
		);

		const frameQueue: AgentFrame[] = [];
		let notifyQueue: (() => void) | null = null;
		const pushFrame = (frame: AgentFrame): void => {
			frameQueue.push(frame);
			if (notifyQueue) {
				const fn = notifyQueue;
				notifyQueue = null;
				fn();
			}
		};

		const hub = createToolCallbackHub({
			onStep: (step) => pushFrame({ type: "step", ...step }),
			onTool: (name, state) => pushFrame({ type: "tool", name, state }),
			onProposal: (proposal) => pushFrame({ type: "proposal", proposal }),
			onDraft: (draft) => pushFrame({ type: "draft", draft }),
			onStageSignal: (signal) => pushFrame({ type: "stage_signal", signal }),
			onVerification: (verification) =>
				pushFrame({ type: "verification", verification }),
		});

		const rateTool = createRateTool(this.rateService, guard);
		const accountSummaryTool = createAccountSummaryTool(this.accountService, guard);
		const planExposureTool = createPlanExposureTool(this.planService, guard);
		const planCostTool = createPlanCostTool(this.reportService, guard);
		const upcomingActionsTool = createUpcomingActionsTool(
			this.planService,
			this.reminderService,
			guard,
		);
		const draftPlanTool = createDraftPlanTool({
			planService: this.planService,
			prisma: this.prisma,
			guard,
			agentRunId: params.agentRunId,
			onDraft: hub.captureLegacyDraft,
		});
		const proposeCreateTool = createProposePlanCreateTool({
			proposalService: this.proposalService,
			guard,
			conversationId: params.conversationId,
			agentRunId: params.agentRunId,
			requestId: params.requestId,
			callbacks: {
				onProposal: hub.captureProposal,
				onStageSignal: hub.captureStageSignal,
				onLegacyDraft: hub.captureLegacyDraft,
			},
		});
		const proposeAdjustTool = createProposePlanAdjustTool({
			proposalService: this.proposalService,
			planService: this.planService,
			guard,
			conversationId: params.conversationId,
			agentRunId: params.agentRunId,
			requestId: params.requestId,
			callbacks: {
				onProposal: hub.captureProposal,
				onStageSignal: hub.captureStageSignal,
			},
		});

		const planProposalTools = [
			proposeCreateTool,
			proposeAdjustTool,
			draftPlanTool,
			planExposureTool,
		];

		const specialistTools: SpecialistToolMap = {
			market: [rateTool],
			ledger: [
				accountSummaryTool,
				planExposureTool,
				planCostTool,
				upcomingActionsTool,
			],
			plan: planProposalTools,
			explainer: [accountSummaryTool, planExposureTool, planCostTool, rateTool],
		};
		const allTools = [
			rateTool,
			accountSummaryTool,
			planExposureTool,
			planCostTool,
			upcomingActionsTool,
			proposeCreateTool,
			proposeAdjustTool,
			draftPlanTool,
		];

		let memberCount = 1;
		try {
			memberCount = Math.max(
				1,
				await this.prisma.membership.count({
					where: {
						organizationId: params.actor.organizationId,
						status: "ACTIVE",
					},
				}),
			);
		} catch (error) {
			this.logger.warn(
				`查询组织活跃成员数失败 org=${params.actor.organizationId}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		const normalizedHistory: ZhiheHistoryMessage[] = params.history.map((m) => ({
			role: m.role === "assistant" ? "assistant" : "user",
			content: m.content,
			createdAt: m.createdAt ?? new Date(0).toISOString(),
			hasFrozenSlots: Boolean(m.hasFrozenSlots),
		}));

		let graphDone = false;
		let graphError: unknown = null;
		const graphPromise = runZhiheGraph({
			llm,
			prisma: this.prisma,
			auditService: this.auditService,
			lockResolver: this.lockResolver,
			logger: this.logger,
			specialistTools,
			allTools,
			getCapturedArtifacts: hub.getCaptured,
			loadWorkspaceAnchors: () => this.loadWorkspaceAnchors(params),
			initialState: {
				actor: params.actor,
				conversationId: params.conversationId,
				agentRunId: params.agentRunId,
				requestId: params.requestId,
				memberCount,
				baseCurrency: null,
				prepPreference: null,
				onboardingCompleted: true,
				orgToolsEnabled: this.config.orgToolsEnabled,
				pageContext: null,
				explicitIntent: params.explicitIntent ?? null,
				activeProposalsSummary: [],
				historyMessages: normalizedHistory,
				userContent: params.userContent,
			},
			callbacks: {
				onStep: (step) => pushFrame({ type: "step", ...step }),
				onTool: (name, state) => pushFrame({ type: "tool", name, state }),
				onProposal: (proposal) => pushFrame({ type: "proposal", proposal }),
				onDraft: (draft) => pushFrame({ type: "draft", draft }),
				onStageSignal: (signal) => pushFrame({ type: "stage_signal", signal }),
				onVerification: (verification) =>
					pushFrame({ type: "verification", verification }),
			},
			signal: params.signal,
		});

		let graphOutput: Awaited<ReturnType<typeof runZhiheGraph>> | null = null;
		void graphPromise
			.then((out) => {
				graphOutput = out;
			})
			.catch((err: unknown) => {
				graphError = err;
			})
			.finally(() => {
				graphDone = true;
				if (notifyQueue) {
					const fn = notifyQueue;
					notifyQueue = null;
					fn();
				}
			});

		while (!graphDone || frameQueue.length > 0) {
			if (params.signal.aborted) return;
			if (frameQueue.length > 0) {
				const frame = frameQueue.shift();
				if (frame) yield frame;
				continue;
			}
			await new Promise<void>((resolve) => {
				notifyQueue = resolve;
			});
		}

		if (graphError) {
			throw graphError;
		}
		if (params.signal.aborted || !graphOutput) {
			return;
		}

		const result: Awaited<ReturnType<typeof runZhiheGraph>> = graphOutput;
		const content = result.finalReply;
		const useSlowFakeStream =
			this.config.e2eFakeStream &&
			this.config.e2eFakeIntervalMs > 0 &&
			content === E2E_FAKE_REPLY;
		const sliceSize = useSlowFakeStream ? 1 : STREAM_TOKEN_SLICE_SIZE;
		const sliceDelayMs = useSlowFakeStream ? this.config.e2eFakeIntervalMs : 0;

		for (let offset = 0; offset < content.length; offset += sliceSize) {
			if (params.signal.aborted) return;
			yield {
				type: "token",
				delta: content.slice(offset, offset + sliceSize),
			};
			if (sliceDelayMs > 0 && offset + sliceSize < content.length) {
				try {
					await delay(sliceDelayMs, undefined, { signal: params.signal });
				} catch {
					return;
				}
			}
		}

		this.logger.log(
			`AI 流结束：model=${params.modelKey} agentRunId=${params.agentRunId} inputTokens=${result.usage.inputTokens} outputTokens=${result.usage.outputTokens} fallback=${result.usedFactualFallback}`,
		);
		yield {
			type: "done",
			content,
			usage: result.usage,
			model: params.modelKey,
			planDraft: result.legacyDraft,
			resolvedSlots: result.renderedSlots,
			createdProposalId: result.createdProposal?.id ?? null,
		};
	}
}
