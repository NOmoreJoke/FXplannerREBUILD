import type { Logger } from "@nestjs/common";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
	AIMessage,
	HumanMessage,
	SystemMessage,
	ToolMessage,
	type AIMessageChunk,
	type BaseMessage,
} from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { END, START, StateGraph } from "@langchain/langgraph";
import type { AuditService } from "../../audit/audit.service";
import type { OrganizationLockResolver } from "../../authorization/guards/organization-lock.guard";
import type { PrismaService } from "../../prisma/prisma.service";
import type { ProposalViewDto } from "../../proposal/dto/proposal.dto";
import type { AiPlanDraftDto } from "../dto/ai.dto";
import { buildZhiheContextMessages } from "./context-budget";
import { evaluateDeterministicRuleEngine } from "./deterministic-rule-engine";
import { buildFactualFallbackReply } from "./factual-template";
import { routeZhiheIntent } from "./intent-router";
import { evaluatePreDispatchGate } from "./pre-dispatch-gate";
import {
	selectZhiheSystemPrompt,
	ZHIHE_REWRITE_INSTRUCTION_PREFIX,
} from "./prompts";
import {
	extractSlotsFromProposal,
	extractSlotsFromToolOutput,
} from "./slot-extractor";
import {
	ZhiheGraphAnnotation,
	type ActiveProposalSummary,
	type PageContextSummary,
	type ResolvedSlot,
	type ShortCircuitReason,
	type SpecialistFinding,
	type SpecialistId,
	type StageSignalPayload,
	type ZhiheGraphState,
	type ZhiheStepEvent,
	type ZhiheVerificationPayload,
} from "./zhihe.state";

/**
 * 知禾多智能体 LangGraph 编排核心（agent-设计规格.md §2 & §6）：
 * - 图拓扑：preDispatchGate → intentRouter → specialistExec → [factualFallback | synthesize] → ruleEngine → [rewrite(≤1次) | factualFallback]
 * - 硬边界：专员数 ≤ 2、子图 ≤ 4 轮（等价 recursionLimit=8）、主图 recursionLimit = 20、重写 ≤ 1 次
 * - 流式纪律（D-A1）：step/tool/proposal/stage_signal 实时发出；正文全文过检后再切片下发 token
 */

export const MAX_MAIN_GRAPH_RECURSION_LIMIT = 20;
export const SPECIALIST_MAX_TURNS = 4;

export type SpecialistToolMap = Record<SpecialistId, StructuredToolInterface[]>;

export interface ZhiheGraphCallbacks {
	onStep?: (step: ZhiheStepEvent) => void;
	onTool?: (name: string, state: "start" | "end") => void;
	onProposal?: (proposal: ProposalViewDto) => void;
	onDraft?: (draft: AiPlanDraftDto) => void;
	onStageSignal?: (signal: StageSignalPayload) => void;
	onVerification?: (verification: ZhiheVerificationPayload) => void;
}

export interface CapturedToolArtifacts {
	proposal: ProposalViewDto | null;
	legacyDraft: AiPlanDraftDto | null;
	stageSignal: StageSignalPayload | null;
}

export interface WorkspaceAnchorPayload {
	baseCurrency: string | null;
	prepPreference: string | null;
	onboardingCompleted: boolean;
	pageContext: PageContextSummary | null;
	activeProposalsSummary: ActiveProposalSummary[];
}

export interface RunZhiheGraphParams {
	llm: BaseChatModel;
	prisma: Pick<PrismaService, "membership" | "ledgerRevision">;
	auditService: Pick<AuditService, "recordStandalone">;
	lockResolver: OrganizationLockResolver;
	logger?: Pick<Logger, "warn">;
	specialistTools: SpecialistToolMap;
	allTools: readonly StructuredToolInterface[];
	getCapturedArtifacts?: () => CapturedToolArtifacts;
	loadWorkspaceAnchors?: () => Promise<WorkspaceAnchorPayload>;
	initialState: Omit<
		ZhiheGraphState,
		| "routedSpecialists"
		| "executionMode"
		| "shortCircuitReason"
		| "stageSignal"
		| "slotRegistry"
		| "specialistFindings"
		| "createdProposal"
		| "legacyDraft"
		| "draftReply"
		| "rewriteCount"
		| "ruleViolations"
		| "finalReply"
		| "renderedSlots"
		| "usedFactualFallback"
		| "verificationLayer"
	>;
	callbacks?: ZhiheGraphCallbacks;
	signal: AbortSignal;
}

export interface ZhiheGraphRunOutput {
	finalReply: string;
	renderedSlots: Record<string, ResolvedSlot>;
	createdProposal: ProposalViewDto | null;
	legacyDraft: AiPlanDraftDto | null;
	stageSignal: StageSignalPayload | null;
	usedFactualFallback: boolean;
	usage: { inputTokens: number; outputTokens: number };
	shortCircuitReason: ShortCircuitReason;
}

function extractMessageText(message: BaseMessage | undefined): string {
	if (!message) return "";
	if (typeof message.content === "string") return message.content;
	if (Array.isArray(message.content)) {
		return message.content
			.map((part) =>
				typeof part === "string"
					? part
					: typeof part === "object" &&
							part !== null &&
							"text" in part &&
							typeof part.text === "string"
						? part.text
						: "",
			)
			.join("");
	}
	return "";
}

type ToolCallEntry = NonNullable<AIMessage["tool_calls"]>[number];

interface StreamModelResult {
	text: string;
	toolCalls: ToolCallEntry[];
	aiMessage: AIMessage;
}

const BLOCKING_TOOL_ERROR_MAP: Record<string, ShortCircuitReason> = {
	PROPOSAL_ACTIVE_LIMIT_EXCEEDED: "LIMIT_EXCEEDED",
	ONBOARDING_NOT_COMPLETED: "PERMISSION_DENIED",
	PERMISSION_DENIED: "PERMISSION_DENIED",
	AI_ORG_TOOLS_DISABLED: "LOCKED_OR_DISABLED",
	ORGANIZATION_DATA_LOCKED: "LOCKED_OR_DISABLED",
	ACCOUNT_PENDING_DELETION: "LOCKED_OR_DISABLED",
};

function synthesizeStageSignalForToolError(
	errorCode: string,
	rawMessage: string | null,
): StageSignalPayload | null {
	if (errorCode === "PERMISSION_DENIED") {
		return {
			state: "noperm",
			code: "PERMISSION_DENIED",
			message:
				rawMessage && rawMessage.includes("没有任何变化")
					? rawMessage
					: "当前账号在当前工作区没有创建或调整换汇预演单的操作权限，你的账本没有任何变化。",
			meta: { safeRedirect: "/plans" },
		};
	}
	if (errorCode === "AI_ORG_TOOLS_DISABLED") {
		return {
			state: "org_tools_disabled",
			code: "AI_ORG_TOOLS_DISABLED",
			message: "账本协作工具当前暂未开启，无法起草预演单，你的账本没有任何变化。",
			meta: { safeRedirect: "/plans" },
		};
	}
	if (errorCode === "ONBOARDING_NOT_COMPLETED") {
		return {
			state: "onboarding_required",
			code: "ONBOARDING_NOT_COMPLETED",
			message: "当前尚未完成首次建账，暂时无法试算换汇预演单，请先完成建账。",
			meta: { safeRedirect: "/onboarding" },
		};
	}
	if (errorCode === "PROPOSAL_ACTIVE_LIMIT_EXCEEDED") {
		return {
			state: "limit",
			code: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
			message: "当前待确认预演单已达 20 张上限，请先确认或收起旧预演单后再起草，你的账本没有任何变化。",
			meta: { limit: 20 },
		};
	}
	if (
		errorCode === "ORGANIZATION_DATA_LOCKED" ||
		errorCode === "ACCOUNT_PENDING_DELETION"
	) {
		return {
			state: "noperm",
			code: errorCode,
			message:
				rawMessage && rawMessage.includes("没有任何变化")
					? rawMessage
					: "当前工作区或账号处于锁定处理期间，无法起草或变更方案，你的账本没有任何变化。",
			meta: { safeRedirect: "/data-requests" },
		};
	}
	return null;
}

function tryParseToolErrorPayload(rawContent: string): {
	errorCode: string | null;
	message: string | null;
} {
	try {
		const parsed = JSON.parse(rawContent) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return { errorCode: null, message: null };
		}
		const rec = parsed as Record<string, unknown>;
		const errorCode =
			typeof rec.error === "string"
				? rec.error
				: typeof rec.code === "string"
					? rec.code
					: null;
		const message = typeof rec.message === "string" ? rec.message : null;
		return { errorCode, message };
	} catch {
		return { errorCode: null, message: null };
	}
}

async function invokeModelViaStream(
	model: {
		stream: (
			input: BaseMessage[],
			options?: { signal?: AbortSignal },
		) => Promise<AsyncIterable<AIMessageChunk>>;
	},
	messages: BaseMessage[],
	signal: AbortSignal,
	usage: { inputTokens: number; outputTokens: number },
): Promise<StreamModelResult> {
	let accumulated: AIMessageChunk | null = null;
	let fallbackText = "";
	const stream = await model.stream(messages, { signal });
	for await (const chunk of stream) {
		if (signal.aborted) {
			break;
		}
		accumulated = accumulated ? accumulated.concat(chunk) : chunk;
		if (typeof chunk.content === "string" && chunk.content.length > 0) {
			fallbackText += chunk.content;
		}
		if (chunk.usage_metadata) {
			if (typeof chunk.usage_metadata.input_tokens === "number") {
				usage.inputTokens += chunk.usage_metadata.input_tokens;
			}
			if (typeof chunk.usage_metadata.output_tokens === "number") {
				usage.outputTokens += chunk.usage_metadata.output_tokens;
			}
		}
	}

	const text = accumulated ? extractMessageText(accumulated) : fallbackText;
	const toolCalls = accumulated?.tool_calls ?? [];
	const aiMessage = new AIMessage({
		content: text,
		...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
		...(accumulated?.id ? { id: accumulated.id } : {}),
	});

	return { text, toolCalls, aiMessage };
}

export async function runZhiheGraph(
	params: RunZhiheGraphParams,
): Promise<ZhiheGraphRunOutput> {
	const usage = { inputTokens: 0, outputTokens: 0 };
	let blockFallbackMessage: string | null = null;
	let gateStageSignal: StageSignalPayload | null = null;
	let specialistFailedAfterArtifact = false;
	let specialistEmptyNoToolTurn = false;

	const toolMap = new Map<string, StructuredToolInterface>();
	for (const t of params.allTools) {
		toolMap.set(t.name, t);
	}

	const collectSelectedTools = (
		specialists: readonly SpecialistId[],
	): StructuredToolInterface[] => {
		const seen = new Set<string>();
		const list: StructuredToolInterface[] = [];
		for (const s of specialists) {
			for (const t of params.specialistTools[s] ?? []) {
				if (!seen.has(t.name)) {
					seen.add(t.name);
					list.push(t);
				}
			}
		}
		return list;
	};

	const readOrgLedgerRevisions = async (): Promise<Record<string, string>> => {
		try {
			const rows = await params.prisma.ledgerRevision.findMany({
				where: { organizationId: params.initialState.actor.organizationId },
				select: { currencyCode: true, revision: true },
			});
			const map: Record<string, string> = {};
			for (const row of rows) {
				map[row.currencyCode] = row.revision.toString();
			}
			return map;
		} catch (error) {
			params.logger?.warn(
				`读取 LedgerRevision 失败: ${error instanceof Error ? error.message : String(error)}`,
			);
			return {};
		}
	};

	const graph = new StateGraph(ZhiheGraphAnnotation)
		.addNode("preDispatchGate", async (state) => {
			const gate = await evaluatePreDispatchGate(
				{
					prisma: params.prisma,
					auditService: params.auditService,
					lockResolver: params.lockResolver,
					logger: params.logger,
				},
				{
					actor: state.actor,
					conversationId: state.conversationId,
					agentRunId: state.agentRunId,
					requestId: state.requestId,
					userContent: state.userContent,
					explicitIntent: state.explicitIntent,
					onboardingCompleted: state.onboardingCompleted,
					orgToolsEnabled: state.orgToolsEnabled,
					memberCount: state.memberCount,
				},
			);

			if (!gate.allow) {
				blockFallbackMessage = gate.blockMessage ?? null;
				if (gate.stageSignal) {
					gateStageSignal = gate.stageSignal;
					params.callbacks?.onStageSignal?.(gate.stageSignal);
				}
				return {
					shortCircuitReason: gate.shortCircuitReason,
					stageSignal: gate.stageSignal,
					usedFactualFallback: true,
				};
			}
			if (params.loadWorkspaceAnchors) {
				const anchors = await params.loadWorkspaceAnchors();
				return {
					shortCircuitReason: null,
					baseCurrency: anchors.baseCurrency,
					prepPreference: anchors.prepPreference,
					onboardingCompleted: anchors.onboardingCompleted,
					pageContext: anchors.pageContext,
					activeProposalsSummary: anchors.activeProposalsSummary,
				};
			}
			return { shortCircuitReason: null };
		})
		.addNode("intentRouter", (state) => {
			params.callbacks?.onStep?.({
				step: 1,
				label: "读取当前账本与参考牌价",
				state: "running",
			});
			const decision = routeZhiheIntent({
				userContent: state.userContent,
				explicitIntent: state.explicitIntent,
				pageContextType: state.pageContext?.type ?? null,
				pageContextId: state.pageContext?.id ?? null,
				hasActiveProposal: state.activeProposalsSummary.length > 0,
			});
			return {
				routedSpecialists: decision.specialists.slice(0, 2),
				executionMode: decision.executionMode,
			};
		})
		.addNode("specialistExec", async (state) => {
			const nowIso = new Date().toISOString();
			const { messages } = buildZhiheContextMessages({
				memberCount: state.memberCount,
				baseCurrency: state.baseCurrency,
				prepPreference: state.prepPreference,
				onboardingCompleted: state.onboardingCompleted,
				orgToolsEnabled: state.orgToolsEnabled,
				nowUtcIso: nowIso,
				routedSpecialists: state.routedSpecialists,
				pageContext: state.pageContext,
				activeProposalsSummary: state.activeProposalsSummary,
				historyMessages: state.historyMessages,
				userContent: state.userContent,
			});

			const scopedTools = collectSelectedTools(state.routedSpecialists);
			const modelWithTools =
				scopedTools.length > 0 && typeof params.llm.bindTools === "function"
					? params.llm.bindTools(scopedTools)
					: params.llm;

			const loopMessages: BaseMessage[] = [...messages];
			let lastAiText = "";
			const newToolOutputs: Array<{ toolName: string; content: string }> = [];
			const findings: SpecialistFinding[] = [];
			const slotRegistry: Record<string, ResolvedSlot> = {};
			let blockingReasonFromTool: ShortCircuitReason = null;

			try {
				for (let turn = 0; turn < SPECIALIST_MAX_TURNS; turn += 1) {
					if (params.signal.aborted) break;

					const res = await invokeModelViaStream(
						modelWithTools,
						loopMessages,
						params.signal,
						usage,
					);
					if (params.signal.aborted) break;

					loopMessages.push(res.aiMessage);

					if (res.toolCalls.length === 0) {
						lastAiText = res.text;
						if (lastAiText.length === 0 && newToolOutputs.length === 0) {
							specialistEmptyNoToolTurn = true;
						}
						break;
					}

					const toolMessages = await Promise.all(
						res.toolCalls.map(async (tc, idx) => {
							const toolName = tc.name;
							const toolCallId = tc.id ?? `tool_call_${turn}_${idx}`;
							const registeredTool = toolMap.get(toolName);
							params.callbacks?.onTool?.(toolName, "start");
							let rawOutputText: string;
							if (!registeredTool) {
								rawOutputText = JSON.stringify({
									error: "TOOL_NOT_FOUND",
									message: `未找到工具 ${toolName}`,
								});
							} else {
								try {
									const invoked: unknown = await registeredTool.invoke(
										tc.args as Record<string, unknown>,
										{ signal: params.signal },
									);
									rawOutputText =
										typeof invoked === "string"
											? invoked
											: invoked &&
													typeof invoked === "object" &&
													"content" in invoked
												? String((invoked as { content: unknown }).content)
												: JSON.stringify(invoked ?? "");
								} catch (toolError) {
									rawOutputText = JSON.stringify({
										error: "INVALID_TOOL_INPUT",
										message:
											toolError instanceof Error
												? toolError.message
												: String(toolError),
									});
								}
							}
							params.callbacks?.onTool?.(toolName, "end");
							newToolOutputs.push({ toolName, content: rawOutputText });
							return new ToolMessage({
								tool_call_id: toolCallId,
								name: toolName,
								content: rawOutputText,
							});
						}),
					);
					loopMessages.push(...toolMessages);

					const midArtifacts = params.getCapturedArtifacts?.();
					if (
						midArtifacts?.stageSignal &&
						(midArtifacts.stageSignal.state === "limit" ||
							midArtifacts.stageSignal.state === "onboarding_required")
					) {
						blockingReasonFromTool =
							midArtifacts.stageSignal.state === "limit"
								? "LIMIT_EXCEEDED"
								: "PERMISSION_DENIED";
						break;
					}

					// R2-1：如果本轮任何 propose_plan_* 工具在 tool-guard 被拒绝，立即合成 stageSignal 并中断循环（不再二次调 LLM）
					let proposeBlockedThisTurn = false;
					for (const tm of toolMessages) {
						if (!String(tm.name ?? "").startsWith("propose_plan_")) continue;
						const parsedErr = tryParseToolErrorPayload(String(tm.content));
						if (parsedErr.errorCode && parsedErr.errorCode in BLOCKING_TOOL_ERROR_MAP) {
							blockingReasonFromTool =
								BLOCKING_TOOL_ERROR_MAP[parsedErr.errorCode] ?? "PERMISSION_DENIED";
							if (!midArtifacts?.stageSignal) {
								const synthesized = synthesizeStageSignalForToolError(
									parsedErr.errorCode,
									parsedErr.message,
								);
								if (synthesized) {
									gateStageSignal = synthesized;
									params.callbacks?.onStageSignal?.(synthesized);
								}
							}
							proposeBlockedThisTurn = true;
							break;
						}
					}
					if (proposeBlockedThisTurn) {
						break;
					}
				}
			} catch (error) {
				if (params.signal.aborted) {
					throw error;
				}
				const caughtArtifacts = params.getCapturedArtifacts?.();
				if (caughtArtifacts?.proposal || newToolOutputs.length > 0) {
					specialistFailedAfterArtifact = true;
				} else {
					throw error;
				}
			}

			const artifacts = params.getCapturedArtifacts?.() ?? {
				proposal: null,
				legacyDraft: null,
				stageSignal: gateStageSignal,
			};
			const resolvedStageSignal = artifacts.stageSignal ?? gateStageSignal;

			const ledgerRevisions =
				newToolOutputs.length > 0 ? await readOrgLedgerRevisions() : {};

			for (const out of newToolOutputs) {
				const { slots, parsedJson } = extractSlotsFromToolOutput({
					toolName: out.toolName,
					rawContent: out.content,
					asOfIso: nowIso,
					ledgerRevisions,
					createdProposal: artifacts.proposal,
				});
				Object.assign(slotRegistry, slots);

				const errorCode =
					typeof parsedJson.error === "string"
						? parsedJson.error
						: typeof parsedJson.code === "string"
							? parsedJson.code
							: undefined;
				if (errorCode && errorCode in BLOCKING_TOOL_ERROR_MAP) {
					const mapped = BLOCKING_TOOL_ERROR_MAP[errorCode] ?? null;
					// 只有 propose_* 触发阻断或产生了 stageSignal 才整轮短路走确定性模板
					if (
						resolvedStageSignal !== null ||
						out.toolName.startsWith("propose_plan_")
					) {
						blockingReasonFromTool = mapped;
					}
				}

				findings.push({
					specialist: state.routedSpecialists[0] ?? "ledger",
					toolName: out.toolName,
					ok: !errorCode,
					...(errorCode ? { errorCode } : {}),
					rawJson: parsedJson,
				});
			}

			if (artifacts.proposal) {
				Object.assign(
					slotRegistry,
					extractSlotsFromProposal(
						artifacts.proposal,
						artifacts.proposal.kind === "PLAN_ADJUST"
							? "propose_plan_adjust"
							: "propose_plan_create",
						nowIso,
					),
				);
			}

			params.callbacks?.onStep?.({
				step: 1,
				label: "读取当前账本与参考牌价",
				state: "done",
			});
			params.callbacks?.onStep?.({
				step: 2,
				label: "试算并核对先买先用成本",
				state: "running",
			});
			params.callbacks?.onStep?.({
				step: 2,
				label: "试算并核对先买先用成本",
				state: "done",
			});

			const finalStageSignal = resolvedStageSignal;
			const isShortCircuitBlocked =
				blockingReasonFromTool !== null || finalStageSignal !== null;

			return {
				slotRegistry,
				specialistFindings: findings,
				createdProposal: artifacts.proposal,
				legacyDraft: artifacts.legacyDraft,
				stageSignal: finalStageSignal,
				draftReply: isShortCircuitBlocked ? "" : lastAiText,
				shortCircuitReason:
					blockingReasonFromTool ??
					(finalStageSignal?.state === "limit" ? "LIMIT_EXCEEDED" : null),
				usedFactualFallback: isShortCircuitBlocked,
			};
		})
		.addNode("synthesize", async (state) => {
			params.callbacks?.onStep?.({
				step: 3,
				label: "核对账本数字与表达边界",
				state: "running",
			});

			if (specialistFailedAfterArtifact) {
				return { draftReply: "", usedFactualFallback: true };
			}

			if (specialistEmptyNoToolTurn || state.draftReply.trim().length > 0) {
				return { draftReply: state.draftReply };
			}

			try {
				const slotSummary = Object.values(state.slotRegistry)
					.map((s) => `{{${s.key}}}=${s.display}`)
					.join("; ");
				const synthPrompt: BaseMessage[] = [
					new SystemMessage(selectZhiheSystemPrompt(state.memberCount)),
					new HumanMessage(
						`用户问题：${state.userContent}\n已核实槽位：${slotSummary || "无"}\n请仅基于以上已核实事实用温柔克制的知禾第一人称写出简明中文回答。`,
					),
				];
				const res = await invokeModelViaStream(
					params.llm,
					synthPrompt,
					params.signal,
					usage,
				);
				return { draftReply: res.text };
			} catch (error) {
				if (params.signal.aborted) throw error;
				if (
					state.createdProposal ||
					Object.keys(state.slotRegistry).length > 0 ||
					state.specialistFindings.length > 0
				) {
					return { draftReply: "", usedFactualFallback: true };
				}
				throw error;
			}
		})
		.addNode("ruleEngine", (state) => {
			if (specialistEmptyNoToolTurn) {
				return {
					ruleViolations: [],
					finalReply: "",
					renderedSlots: {},
				};
			}
			if (state.usedFactualFallback || !state.draftReply.trim()) {
				return {
					ruleViolations: [
						{ type: "UNKNOWN_SLOT", detail: "合成输出为空或已转交确定性事实模板" },
					],
				};
			}

			const checked = evaluateDeterministicRuleEngine({
				text: state.draftReply,
				slotRegistry: state.slotRegistry,
				userContent: state.userContent,
				memberCount: state.memberCount,
			});

			return {
				ruleViolations: checked.violations,
				finalReply: checked.renderedText,
				renderedSlots: checked.renderedSlots,
			};
		})
		.addNode("rewriteReply", async (state) => {
			const violationNotes = state.ruleViolations
				.map((v, idx) => `${idx + 1}. ${v.detail}`)
				.join("\n");
			const allowedSlotHint = Object.values(state.slotRegistry)
				.map((s) => `{{${s.key}}} (${s.display})`)
				.join("、");

			try {
				const rewriteMsgs: BaseMessage[] = [
					new SystemMessage(selectZhiheSystemPrompt(state.memberCount)),
					new HumanMessage(
						`${ZHIHE_REWRITE_INSTRUCTION_PREFIX}\n违规明细：\n${violationNotes}\n可用槽位：${allowedSlotHint || "无"}\n用户原问题：${state.userContent}\n原草稿：\n${state.draftReply}`,
					),
				];
				const res = await invokeModelViaStream(
					params.llm,
					rewriteMsgs,
					params.signal,
					usage,
				);
				return {
					draftReply: res.text,
					rewriteCount: state.rewriteCount + 1,
				};
			} catch (error) {
				if (params.signal.aborted) throw error;
				return {
					rewriteCount: state.rewriteCount + 1,
					usedFactualFallback: true,
				};
			}
		})
		.addNode("factualFallback", (state) => {
			const fallback = buildFactualFallbackReply({
				memberCount: state.memberCount,
				slotRegistry: state.slotRegistry,
				findings: state.specialistFindings,
				createdProposal: state.createdProposal,
				stageSignal: state.stageSignal,
				shortCircuitMessage: blockFallbackMessage,
			});
			return {
				finalReply: fallback.text,
				renderedSlots: fallback.renderedSlots,
				usedFactualFallback: true,
			};
		})
		.addEdge(START, "preDispatchGate")
		.addConditionalEdges("preDispatchGate", (state) =>
			state.shortCircuitReason ? "factualFallback" : "intentRouter",
		)
		.addEdge("intentRouter", "specialistExec")
		.addConditionalEdges("specialistExec", (state) =>
			state.usedFactualFallback || state.shortCircuitReason !== null
				? "factualFallback"
				: "synthesize",
		)
		.addEdge("synthesize", "ruleEngine")
		.addConditionalEdges("ruleEngine", (state) => {
			if (state.usedFactualFallback) {
				return "factualFallback";
			}
			if (state.ruleViolations.length === 0) {
				return END;
			}
			if (state.rewriteCount < 1) {
				return "rewriteReply";
			}
			return "factualFallback";
		})
		.addConditionalEdges("rewriteReply", (state) =>
			state.usedFactualFallback ? "factualFallback" : "ruleEngine",
		)
		.addEdge("factualFallback", END)
		.compile();

	const finalState = await graph.invoke(
		{
			...params.initialState,
			routedSpecialists: [],
			executionMode: "sequential",
			shortCircuitReason: null,
			stageSignal: null,
			slotRegistry: {},
			specialistFindings: [],
			createdProposal: null,
			legacyDraft: null,
			draftReply: "",
			rewriteCount: 0,
			ruleViolations: [],
			finalReply: "",
			renderedSlots: {},
			usedFactualFallback: false,
			verificationLayer: "deterministic_rule",
		},
		{
			signal: params.signal,
			recursionLimit: MAX_MAIN_GRAPH_RECURSION_LIMIT,
		},
	);

	params.callbacks?.onStep?.({
		step: 3,
		label: "核对账本数字与表达边界",
		state: "done",
	});
	params.callbacks?.onVerification?.({
		layer: "deterministic_rule",
		fallbackUsed: finalState.usedFactualFallback,
	});

	return {
		finalReply: finalState.finalReply,
		renderedSlots: finalState.renderedSlots,
		createdProposal: finalState.createdProposal,
		legacyDraft: finalState.legacyDraft,
		stageSignal: finalState.stageSignal,
		usedFactualFallback: finalState.usedFactualFallback,
		usage,
		shortCircuitReason: finalState.shortCircuitReason,
	};
}

export function createToolCallbackHub(callbacks?: ZhiheGraphCallbacks): {
	captureProposal: (proposal: ProposalViewDto) => void;
	captureLegacyDraft: (draft: AiPlanDraftDto) => void;
	captureStageSignal: (signal: StageSignalPayload) => void;
	getCaptured: () => CapturedToolArtifacts;
} {
	let proposal: ProposalViewDto | null = null;
	let legacyDraft: AiPlanDraftDto | null = null;
	let stageSignal: StageSignalPayload | null = null;

	return {
		captureProposal: (item) => {
			proposal = item;
			callbacks?.onProposal?.(item);
		},
		captureLegacyDraft: (draft) => {
			legacyDraft = draft;
			callbacks?.onDraft?.(draft);
		},
		captureStageSignal: (signal) => {
			stageSignal = signal;
			callbacks?.onStageSignal?.(signal);
		},
		getCaptured: () => ({ proposal, legacyDraft, stageSignal }),
	};
}
