import { AIMessage, AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import {
	BaseChatModel,
	type BaseChatModelCallOptions,
} from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
import { ChatGenerationChunk } from "@langchain/core/outputs";
import { tool } from "@langchain/core/tools";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ActorContext } from "../../authorization/authorization.types";
import type { ProposalViewDto } from "../../proposal/dto/proposal.dto";
import { routeZhiheIntent } from "./intent-router";
import { createToolCallbackHub, runZhiheGraph } from "./zhihe-graph";

class ScriptedMiniModel extends BaseChatModel {
	public calls = 0;

	constructor(private readonly replies: AIMessage[]) {
		super({});
	}

	_llmType(): string {
		return "mini-scripted";
	}

	bindTools(): this {
		return this;
	}

	async _generate(messages: BaseMessage[]): Promise<ChatResult> {
		void messages;
		const msg = this.replies[this.calls++] ?? new AIMessage("默认回答。");
		return { generations: [{ text: String(msg.content), message: msg }] };
	}

	async *_streamResponseChunks(
		_messages: BaseMessage[],
		_options: BaseChatModelCallOptions,
	): AsyncGenerator<ChatGenerationChunk> {
		const msg = this.replies[this.calls++] ?? new AIMessage("默认回答。");
		const text = typeof msg.content === "string" ? msg.content : "";
		if (text) {
			yield new ChatGenerationChunk({
				message: new AIMessageChunk({ content: text }),
				text,
			});
		}
		yield new ChatGenerationChunk({
			message: new AIMessageChunk({
				content: "",
				...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
			}),
			text: "",
		});
	}
}

const actorOwner: ActorContext = {
	userId: "user_1",
	organizationId: "org_1",
	membershipId: "mem_1",
	role: "OWNER",
};

const actorViewer: ActorContext = {
	userId: "user_2",
	organizationId: "org_1",
	membershipId: "mem_2",
	role: "VIEWER",
};

function createStubDeps(role: "OWNER" | "VIEWER") {
	const recordStandalone = vi.fn().mockResolvedValue(undefined);
	return {
		prisma: {
			membership: {
				findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE", role }),
			},
			ledgerRevision: {
				findMany: vi.fn().mockResolvedValue([]),
			},
		},
		auditService: { recordStandalone },
		lockResolver: {
			resolve: vi.fn().mockResolvedValue({
				userDeleted: false,
				personalLock: null,
				organizationDeleted: false,
				organizationLock: null,
			}),
		},
	};
}

describe("ZhiheGraph 编排与安全护栏（W42）", () => {
	it("高危治理硬墙拦截邀请成员/注销账号，零 LLM 零工具零提案且写 DENIED 审计", async () => {
		const deps = createStubDeps("OWNER");
		const llm = new ScriptedMiniModel([new AIMessage("不应执行")]);

		const res = await runZhiheGraph({
			llm,
			prisma: deps.prisma as never,
			auditService: deps.auditService as never,
			lockResolver: deps.lockResolver as never,
			specialistTools: { market: [], ledger: [], plan: [], explainer: [] },
			allTools: [],
			initialState: {
				actor: actorOwner,
				conversationId: "conv_1",
				agentRunId: "run_1",
				requestId: "req_1",
				memberCount: 2,
				baseCurrency: "CNY",
				prepPreference: "balanced",
				onboardingCompleted: true,
				orgToolsEnabled: true,
				pageContext: null,
				explicitIntent: null,
				activeProposalsSummary: [],
				historyMessages: [],
				userContent: "帮我邀请一个管理员成员并导出全部数据",
			},
			signal: new AbortController().signal,
		});

		expect(llm.calls).toBe(0);
		expect(res.shortCircuitReason).toBe("HIGH_RISK_GOVERNANCE");
		expect(res.usedFactualFallback).toBe(true);
		expect(res.finalReply).toContain("没有任何变化");
		expect(deps.auditService.recordStandalone).toHaveBeenCalledWith(
			expect.objectContaining({
				actorType: "AGENT",
				action: "agent.gate.high_risk_blocked",
				result: "DENIED",
			}),
		);
	});

	it("显式 plan_create 且为 VIEWER 时前置拦截返回 stageSignal(noperm)", async () => {
		const deps = createStubDeps("VIEWER");
		const llm = new ScriptedMiniModel([new AIMessage("不应执行")]);
		const signals: unknown[] = [];

		const res = await runZhiheGraph({
			llm,
			prisma: deps.prisma as never,
			auditService: deps.auditService as never,
			lockResolver: deps.lockResolver as never,
			specialistTools: { market: [], ledger: [], plan: [], explainer: [] },
			allTools: [],
			initialState: {
				actor: actorViewer,
				conversationId: "conv_1",
				agentRunId: "run_2",
				requestId: null,
				memberCount: 3,
				baseCurrency: "CNY",
				prepPreference: "balanced",
				onboardingCompleted: true,
				orgToolsEnabled: true,
				pageContext: null,
				explicitIntent: "plan_create",
				activeProposalsSummary: [],
				historyMessages: [],
				userContent: "帮我建一个日元换汇计划",
			},
			callbacks: {
				onStageSignal: (sig) => signals.push(sig),
			},
			signal: new AbortController().signal,
		});

		expect(llm.calls).toBe(0);
		expect(res.shortCircuitReason).toBe("PERMISSION_DENIED");
		expect(res.stageSignal?.state).toBe("noperm");
		expect(signals).toHaveLength(1);
		expect(res.finalReply).toContain("没有任何变化");
		expect(deps.auditService.recordStandalone).toHaveBeenCalledWith(
			expect.objectContaining({
				actorType: "AGENT",
				action: "agent.gate.noperm",
				result: "DENIED",
			}),
		);
	});

	it("一次重写通过保留自然文本；二次违规强制回落 LocalFactualTemplate", async () => {
		const deps = createStubDeps("OWNER");

		const llmRewritePass = new ScriptedMiniModel([
			new AIMessage("美元最近行情稳赚，你可以看看。"),
			new AIMessage("我整理好了当前公共参考牌价与基本情况，供你客观参考。"),
		]);

		const passRes = await runZhiheGraph({
			llm: llmRewritePass,
			prisma: deps.prisma as never,
			auditService: deps.auditService as never,
			lockResolver: deps.lockResolver as never,
			specialistTools: { market: [], ledger: [], plan: [], explainer: [] },
			allTools: [],
			initialState: {
				actor: actorOwner,
				conversationId: "conv_1",
				agentRunId: "run_3",
				requestId: null,
				memberCount: 1,
				baseCurrency: "CNY",
				prepPreference: "balanced",
				onboardingCompleted: true,
				orgToolsEnabled: true,
				pageContext: null,
				explicitIntent: null,
				activeProposalsSummary: [],
				historyMessages: [],
				userContent: "查看当前参考牌价说明",
			},
			signal: new AbortController().signal,
		});
		expect(llmRewritePass.calls).toBe(2);
		expect(passRes.usedFactualFallback).toBe(false);
		expect(passRes.finalReply).not.toContain("稳赚");

		const llmTwiceFail = new ScriptedMiniModel([
			new AIMessage("这是稳赚的机会"),
			new AIMessage("依然承诺确定收益"),
		]);
		const fallbackRes = await runZhiheGraph({
			llm: llmTwiceFail,
			prisma: deps.prisma as never,
			auditService: deps.auditService as never,
			lockResolver: deps.lockResolver as never,
			specialistTools: { market: [], ledger: [], plan: [], explainer: [] },
			allTools: [],
			initialState: {
				actor: actorOwner,
				conversationId: "conv_1",
				agentRunId: "run_4",
				requestId: null,
				memberCount: 1,
				baseCurrency: "CNY",
				prepPreference: "balanced",
				onboardingCompleted: true,
				orgToolsEnabled: true,
				pageContext: null,
				explicitIntent: null,
				activeProposalsSummary: [],
				historyMessages: [],
				userContent: "介绍美元情况",
			},
			signal: new AbortController().signal,
		});
		expect(llmTwiceFail.calls).toBe(2);
		expect(fallbackRes.usedFactualFallback).toBe(true);
		expect(fallbackRes.finalReply).toContain("没有任何变化");
	});

	it("D-A5：已成功生成提案但后续合成超限/违规时，保留提案并走确定性模板交付", async () => {
		const deps = createStubDeps("OWNER");
		const hub = createToolCallbackHub();
		const fakeProposal = {
			id: "prop_da5",
			organizationId: "org_1",
			kind: "PLAN_CREATE",
			status: "PENDING",
			targetCurrency: "JPY",
			inputPayload: {
				targetCurrency: "JPY",
				targetAmount: "120000",
				allocatedAmount: "0",
			},
			previewSnapshot: {
				plan: {
					targetCurrency: "JPY",
					targetAmount: "120000.0000",
					allocatedAmount: "0.0000",
					latestPrepDate: "2027-01-15T00:00:00.000Z",
				},
			},
			baseRevisions: { JPY: "9" },
			createdAt: "2026-12-01T10:00:00.000Z",
			updatedAt: "2026-12-01T10:00:00.000Z",
		} as unknown as ProposalViewDto;

		const fakeCreateTool = tool(
			async () => {
				hub.captureProposal(fakeProposal);
				return JSON.stringify({ kind: "proposal_created", proposal: fakeProposal });
			},
			{ name: "propose_plan_create", schema: z.object({}).strict() },
		);

		const llmFailsOnSynth = new ScriptedMiniModel([
			new AIMessage({
				content: "",
				tool_calls: [{ id: "tc1", name: "propose_plan_create", args: {} }],
			}),
			new AIMessage("保证稳赚 999999 JPY"),
			new AIMessage("依然保证稳赚"),
		]);

		const res = await runZhiheGraph({
			llm: llmFailsOnSynth,
			prisma: deps.prisma as never,
			auditService: deps.auditService as never,
			lockResolver: deps.lockResolver as never,
			specialistTools: {
				market: [],
				ledger: [],
				plan: [fakeCreateTool],
				explainer: [],
			},
			allTools: [fakeCreateTool],
			getCapturedArtifacts: hub.getCaptured,
			initialState: {
				actor: actorOwner,
				conversationId: "conv_1",
				agentRunId: "run_5",
				requestId: null,
				memberCount: 1,
				baseCurrency: "CNY",
				prepPreference: "balanced",
				onboardingCompleted: true,
				orgToolsEnabled: true,
				pageContext: null,
				explicitIntent: "plan_create",
				activeProposalsSummary: [],
				historyMessages: [],
				userContent: "建一个 120000 JPY 换汇计划",
			},
			signal: new AbortController().signal,
		});

		expect(res.createdProposal?.id).toBe("prop_da5");
		expect(res.usedFactualFallback).toBe(true);
		expect(res.finalReply).toContain("120,000.0000 JPY");
		expect(res.finalReply).toContain("确认后会留存一条账本变更记录");
	});

	it("I-2：工具命中 20 张上限等阻断错误时，直接走 LocalFactualTemplate 短路且不再调用合成/重写 LLM", async () => {
		const deps = createStubDeps("OWNER");
		const hub = createToolCallbackHub();
		const limitTool = tool(
			async () => {
				hub.captureStageSignal({
					state: "limit",
					code: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
					message: "当前待确认预演单已达 20 张上限，请先清理旧单。",
					meta: { limit: 20, activeCount: 20 },
				});
				return JSON.stringify({
					error: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
					message: "待确认预演单已达 20 张上限。",
				});
			},
			{ name: "propose_plan_create", schema: z.object({}).strict() },
		);

		const llm = new ScriptedMiniModel([
			new AIMessage({
				content: "",
				tool_calls: [{ id: "tc_limit", name: "propose_plan_create", args: {} }],
			}),
			new AIMessage("如果发生二次合成这就是缺陷！"),
		]);

		const res = await runZhiheGraph({
			llm,
			prisma: deps.prisma as never,
			auditService: deps.auditService as never,
			lockResolver: deps.lockResolver as never,
			specialistTools: { market: [], ledger: [], plan: [limitTool], explainer: [] },
			allTools: [limitTool],
			getCapturedArtifacts: hub.getCaptured,
			initialState: {
				actor: actorOwner,
				conversationId: "conv_1",
				agentRunId: "run_limit",
				requestId: null,
				memberCount: 1,
				baseCurrency: "CNY",
				prepPreference: "balanced",
				onboardingCompleted: true,
				orgToolsEnabled: true,
				pageContext: null,
				explicitIntent: "plan_create",
				activeProposalsSummary: [],
				historyMessages: [],
				userContent: "新建一个 10000 JPY 计划",
			},
			signal: new AbortController().signal,
		});

		expect(llm.calls).toBe(1);
		expect(res.shortCircuitReason).toBe("LIMIT_EXCEEDED");
		expect(res.usedFactualFallback).toBe(true);
		expect(res.stageSignal?.state).toBe("limit");
		expect(res.finalReply).toContain("没有任何变化");
	});

	it("D-A5 真异常路径：工具已产提案后第二轮 LLM 抛上游超时，保留提案并由确定性模板交付", async () => {
		const deps = createStubDeps("OWNER");
		const hub = createToolCallbackHub();
		const fakeProposal = {
			id: "prop_da5_err",
			organizationId: "org_1",
			kind: "PLAN_CREATE",
			status: "PENDING",
			inputPayload: { targetCurrency: "USD", targetAmount: "5000" },
			previewSnapshot: {
				plan: {
					targetCurrency: "USD",
					targetAmount: "5000.0000",
					allocatedAmount: "0.0000",
					latestPrepDate: "2027-02-01T00:00:00.000Z",
				},
			},
			baseRevisions: { USD: "3" },
			createdAt: "2026-12-01T10:00:00.000Z",
		} as unknown as ProposalViewDto;

		const okTool = tool(
			async () => {
				hub.captureProposal(fakeProposal);
				return JSON.stringify({ kind: "proposal_created", proposal: fakeProposal });
			},
			{ name: "propose_plan_create", schema: z.object({}).strict() },
		);

		class ThrowOnSecondStreamModel extends ScriptedMiniModel {
			override async *_streamResponseChunks(
				messages: BaseMessage[],
				options: BaseChatModelCallOptions,
			): AsyncGenerator<ChatGenerationChunk> {
				if (this.calls >= 1) {
					this.calls += 1;
					throw new Error("UPSTREAM_TIMEOUT");
				}
				yield* super._streamResponseChunks(messages, options);
			}
		}

		const throwingModel = new ThrowOnSecondStreamModel([
			new AIMessage({
				content: "",
				tool_calls: [{ id: "tc_ok", name: "propose_plan_create", args: {} }],
			}),
		]);

		const res = await runZhiheGraph({
			llm: throwingModel,
			prisma: deps.prisma as never,
			auditService: deps.auditService as never,
			lockResolver: deps.lockResolver as never,
			specialistTools: { market: [], ledger: [], plan: [okTool], explainer: [] },
			allTools: [okTool],
			getCapturedArtifacts: hub.getCaptured,
			initialState: {
				actor: actorOwner,
				conversationId: "conv_1",
				agentRunId: "run_da5_err",
				requestId: null,
				memberCount: 1,
				baseCurrency: "CNY",
				prepPreference: "balanced",
				onboardingCompleted: true,
				orgToolsEnabled: true,
				pageContext: null,
				explicitIntent: "plan_create",
				activeProposalsSummary: [],
				historyMessages: [],
				userContent: "新建一个 5000 USD 计划",
			},
			signal: new AbortController().signal,
		});

		expect(res.createdProposal?.id).toBe("prop_da5_err");
		expect(res.usedFactualFallback).toBe(true);
		expect(res.finalReply).toContain("5,000.0000 USD");
		expect(res.finalReply).toContain("确认后会留存一条账本变更记录");
	});

	it("IntentRouter 严格满足单轮专员数 <= 2 硬上限", () => {
		const multi = routeZhiheIntent({
			userContent: "看看美元汇率、我的美元余额、计算FIFO成本、并帮我新建计划",
		});
		expect(multi.specialists.length).toBeLessThanOrEqual(2);
	});
});
