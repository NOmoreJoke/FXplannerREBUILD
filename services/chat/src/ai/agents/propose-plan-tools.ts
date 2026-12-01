import { tool } from "@langchain/core/tools";
import { HttpException } from "@nestjs/common";
import { z } from "zod";
import { OnboardingNotCompletedException } from "../../onboarding/onboarding.service";
import type { PlanService } from "../../plan/plan.service";
import { PACE_PREFERENCES } from "../../plan/schedule-builder";
import { ProposalActiveLimitExceededException } from "../../proposal/proposal.errors";
import { buildSupersedeKey } from "../../proposal/proposal-rules";
import type { ProposalViewDto } from "../../proposal/dto/proposal.dto";
import type { ProposalService } from "../../proposal/proposal.service";
import {
	formatAgentToolError,
	type ToolGuardRunner,
} from "../tools/tool-guard";
import type { StageSignalPayload } from "./zhihe.state";

/**
 * Stage 1 预演提案工具（agent-设计规格.md §5.1–§5.2）：
 * - propose_plan_create：严格调 ProposalService.createPendingFromAgent(kind="PLAN_CREATE")
 * - propose_plan_adjust：严格调 ProposalService.createPendingFromAgent(kind="PLAN_ADJUST")
 *
 * 铁律：
 * 1. 严禁直接调用 PlanService.create / adjust / createInTx / adjustInTx；
 * 2. Zod `.strict()` 禁含 userId/organizationId/role/permission；
 * 3. D-A4 缺参反问：缺少目标币种/目标金额/预期用汇日期或多计划歧义时绝不猜测参数；
 * 4. 命中 20 张上限 / 未建账等阻断时通过 callback 输出 StageSignalPayload 并停止继续试探。
 */

export const PROPOSE_PLAN_CREATE_TOOL_NAME = "propose_plan_create";
export const PROPOSE_PLAN_ADJUST_TOOL_NAME = "propose_plan_adjust";

export interface ProposePlanToolCallbacks {
	onProposal: (proposal: ProposalViewDto) => void;
	onStageSignal: (signal: StageSignalPayload) => void;
}

function handleProposalToolError(
	error: unknown,
	callbacks: ProposePlanToolCallbacks,
): string {
	if (error instanceof ProposalActiveLimitExceededException) {
		const resp = error.getResponse() as {
			data?: { limit?: number; activeCount?: number };
		};
		const limit = resp?.data?.limit ?? 20;
		const activeCount = resp?.data?.activeCount ?? limit;
		callbacks.onStageSignal({
			state: "limit",
			code: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
			message: `当前待确认预演单已达 ${limit} 张上限，请先确认或收起旧预演单后再起草，你的账本没有任何变化。`,
			meta: { limit, activeCount },
		});
		return formatAgentToolError(
			"PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
			`待确认预演单已达到 ${limit} 张上限，请立即停止再次生成，引导用户先清理旧预演单，你的账本没有任何变化。`,
		);
	}
	if (error instanceof OnboardingNotCompletedException) {
		callbacks.onStageSignal({
			state: "onboarding_required",
			code: "ONBOARDING_NOT_COMPLETED",
			message: "当前尚未完成首次建账，暂时无法试算换汇预演单，请先完成建账。",
			meta: { safeRedirect: "/onboarding" },
		});
		return formatAgentToolError(
			"ONBOARDING_NOT_COMPLETED",
			"尚未完成首次建账，请引导用户先前往 /onboarding 完成建账。",
		);
	}
	if (error instanceof HttpException) {
		const resp = error.getResponse() as { code?: string; message?: string };
		return formatAgentToolError(
			typeof resp?.code === "string" ? resp.code : "PROPOSAL_INVALID_PARAMS",
			typeof resp?.message === "string"
				? resp.message
				: "参数不符合试算要求，请向用户确认参数后重试。",
		);
	}
	throw error;
}

export function createProposePlanCreateTool(params: {
	proposalService: ProposalService;
	guard: ToolGuardRunner;
	conversationId: string;
	agentRunId: string;
	requestId: string | null;
	callbacks: ProposePlanToolCallbacks;
}) {
	return tool(
		async (input) => {
			const targetCurrency = input.targetCurrency?.trim().toUpperCase();
			const targetAmount = input.targetAmount?.trim();
			const expectUseDate = input.expectUseDate?.trim();
			if (!targetCurrency || !targetAmount || !expectUseDate) {
				return formatAgentToolError(
					"MISSING_REQUIRED_PARAMS",
					"创建换汇计划预演单至少需要目标币种、目标金额和预期用汇日期，请先温和询问用户确认缺失项，严禁猜测默认日期或金额。",
				);
			}

			return params.guard({
				toolName: PROPOSE_PLAN_CREATE_TOOL_NAME,
				scope: "organization",
				requiredPermissions: [
					"agent.use",
					"agent.business_read",
					"agent.draft",
					"plan.create",
				],
				auditDetail: {
					kind: "PLAN_CREATE",
					targetCurrency: targetCurrency.slice(0, 16),
					targetAmount: targetAmount.slice(0, 32),
				},
				run: async (freshActor) => {
					try {
						const payload: Record<string, unknown> = {
							targetCurrency,
							targetAmount,
							expectUseDate,
							...(input.name ? { name: input.name } : {}),
							...(input.allocatedAmount !== undefined
								? { allocatedAmount: input.allocatedAmount }
								: {}),
							...(input.prepLeadDays !== undefined
								? { prepLeadDays: input.prepLeadDays }
								: {}),
							...(input.pacePreference
								? { pacePreference: input.pacePreference }
								: {}),
							...(input.startDate ? { startDate: input.startDate } : {}),
							...(input.purpose ? { purpose: input.purpose } : {}),
						};

						const proposal = await params.proposalService.createPendingFromAgent(
							freshActor,
							{
								kind: "PLAN_CREATE",
								conversationId: params.conversationId,
								agentRunId: params.agentRunId,
								supersedeKey: buildSupersedeKey(
									params.conversationId,
									"PLAN_CREATE",
								),
								inputPayload: payload,
							},
							params.requestId,
						);
						params.callbacks.onProposal(proposal);
						return {
							kind: "proposal_created",
							savedToLedger: false,
							proposal,
						};
					} catch (error) {
						return handleProposalToolError(error, params.callbacks);
					}
				},
			});
		},
		{
			name: PROPOSE_PLAN_CREATE_TOOL_NAME,
			description:
				"起草新建换汇计划的待确认预演单（不会直接记入正式账本，必须由用户明确说出目标币种、金额和预期用汇日期才可调用，禁止自猜默认日期）。",
			schema: z
				.object({
					targetCurrency: z
						.string()
						.optional()
						.describe("3 位目标外币代码，如 USD、JPY"),
					targetAmount: z
						.string()
						.optional()
						.describe("目标外币总金额（正数字符串）"),
					expectUseDate: z
						.string()
						.optional()
						.describe("预期用汇日期（YYYY-MM-DD）"),
					name: z.string().optional().describe("计划名称（可选）"),
					allocatedAmount: z
						.string()
						.optional()
						.describe("拟计入已有未分配外币金额（默认 0）"),
					prepLeadDays: z
						.number()
						.int()
						.optional()
						.describe("提前准备天数（1~30）"),
					pacePreference: z
						.enum(PACE_PREFERENCES)
						.optional()
						.describe("排期节奏偏好：conservative | balanced | aggressive"),
					startDate: z
						.string()
						.optional()
						.describe("开始准备日期（可选 YYYY-MM-DD）"),
					purpose: z.string().optional().describe("用途说明（可选）"),
				})
				.strict(),
		},
	);
}

export function createProposePlanAdjustTool(params: {
	proposalService: ProposalService;
	planService: PlanService;
	guard: ToolGuardRunner;
	conversationId: string;
	agentRunId: string;
	requestId: string | null;
	callbacks: ProposePlanToolCallbacks;
}) {
	return tool(
		async (input) => {
			return params.guard({
				toolName: PROPOSE_PLAN_ADJUST_TOOL_NAME,
				scope: "organization",
				requiredPermissions: [
					"agent.use",
					"agent.business_read",
					"agent.draft",
					"plan.adjust",
				],
				auditDetail: {
					kind: "PLAN_ADJUST",
					...(input.planId ? { planId: input.planId.slice(0, 64) } : {}),
				},
				run: async (freshActor) => {
					let targetPlanId = input.planId?.trim();
					if (!targetPlanId) {
						const activePlans = await params.planService.list(
							freshActor,
							"ACTIVE",
						);
						const firstPlan = activePlans.items[0];
						if (activePlans.items.length === 1 && firstPlan) {
							targetPlanId = firstPlan.id;
						} else if (activePlans.items.length === 0) {
							return formatAgentToolError(
								"MISSING_REQUIRED_PARAMS",
								"当前还没有进行中的换汇计划可供调整，如需新增请说明目标币种、金额与用汇日期，你的账本没有任何变化。",
							);
						} else {
							return formatAgentToolError(
								"AMBIGUOUS_TARGET_PLAN",
								`当前有 ${activePlans.items.length} 个进行中的换汇计划（${activePlans.items
									.slice(0, 5)
									.map((p) => `${p.name}[${p.targetCurrency} ${p.targetAmount}]`)
									.join("、")}），请先向用户确认要调整哪一个计划，你的账本没有任何变化。`,
							);
						}
					}

					try {
						const payload: Record<string, unknown> = {
							planId: targetPlanId,
							...(input.newTargetAmount !== undefined
								? { newTargetAmount: input.newTargetAmount }
								: {}),
							...(input.newAllocAmount !== undefined
								? { newAllocAmount: input.newAllocAmount }
								: {}),
							...(input.newExpectUseDate !== undefined
								? { newExpectUseDate: input.newExpectUseDate }
								: {}),
							...(input.newPrepLeadDays !== undefined
								? { newPrepLeadDays: input.newPrepLeadDays }
								: {}),
							...(input.pacePreference !== undefined
								? { pacePreference: input.pacePreference }
								: {}),
							...(input.newName !== undefined
								? { newName: input.newName }
								: {}),
						};

						const proposal = await params.proposalService.createPendingFromAgent(
							freshActor,
							{
								kind: "PLAN_ADJUST",
								conversationId: params.conversationId,
								agentRunId: params.agentRunId,
								supersedeKey: buildSupersedeKey(
									params.conversationId,
									"PLAN_ADJUST",
									targetPlanId,
								),
								inputPayload: payload,
							},
							params.requestId,
						);
						params.callbacks.onProposal(proposal);
						return {
							kind: "proposal_created",
							savedToLedger: false,
							proposal,
						};
					} catch (error) {
						return handleProposalToolError(error, params.callbacks);
					}
				},
			});
		},
		{
			name: PROPOSE_PLAN_ADJUST_TOOL_NAME,
			description:
				"为已有换汇计划生成调整方案的待确认预演单（绝不直接修改正式计划）。若存在多条计划未指明 planId，将列出候选请求确认。",
			schema: z
				.object({
					planId: z
						.string()
						.optional()
						.describe("目标计划 ID；留空时仅在只有唯一进行中计划时自动定位"),
					newTargetAmount: z.string().optional().describe("新目标金额（正数）"),
					newAllocAmount: z.string().optional().describe("新分配金额（非负数）"),
					newExpectUseDate: z
						.string()
						.optional()
						.describe("新预期用汇日期（YYYY-MM-DD）"),
					newPrepLeadDays: z
						.number()
						.int()
						.optional()
						.describe("新提前准备天数（1~30）"),
					pacePreference: z
						.enum(PACE_PREFERENCES)
						.optional()
						.describe("新排期节奏偏好"),
					newName: z.string().optional().describe("新计划名称"),
				})
				.strict(),
		},
	);
}
