import { describe, expect, it, vi } from "vitest";
import type { ActorContext } from "../../authorization/authorization.types";
import { evaluatePreDispatchGate } from "./pre-dispatch-gate";

const baseOwner: ActorContext = {
	userId: "u_owner",
	organizationId: "org_1",
	membershipId: "m_1",
	role: "OWNER",
};

const baseViewer: ActorContext = {
	userId: "u_viewer",
	organizationId: "org_1",
	membershipId: "m_2",
	role: "VIEWER",
};

function makeDeps(overrides?: {
	resolve?: ReturnType<typeof vi.fn>;
	findUnique?: ReturnType<typeof vi.fn>;
}) {
	const recordStandalone = vi.fn().mockResolvedValue(undefined);
	const warn = vi.fn();
	return {
		deps: {
			prisma: {
				membership: {
					findUnique:
						overrides?.findUnique ??
						vi.fn().mockResolvedValue({ status: "ACTIVE", role: "OWNER" }),
				},
			},
			auditService: { recordStandalone },
			lockResolver: {
				resolve:
					overrides?.resolve ??
					vi.fn().mockResolvedValue({
						userDeleted: false,
						personalLock: null,
						organizationDeleted: false,
						organizationLock: null,
					}),
			},
			logger: { warn },
		},
		recordStandalone,
		warn,
	};
}

describe("evaluatePreDispatchGate（W42 零 LLM 前置安全门控）", () => {
	it("个人账号注销锁或已删除 → 拦截、记 DENIED 审计、文案含没有任何变化", async () => {
		const { deps, recordStandalone } = makeDeps({
			resolve: vi.fn().mockResolvedValue({
				userDeleted: false,
				personalLock: { id: "dr_1", type: "DELETION" },
				organizationDeleted: false,
				organizationLock: null,
			}),
		});

		const res = await evaluatePreDispatchGate(deps as never, {
			actor: baseOwner,
			conversationId: "conv_1",
			agentRunId: "run_lock_p",
			requestId: "req_1",
			userContent: "看看美元汇率",
			explicitIntent: null,
			onboardingCompleted: true,
			orgToolsEnabled: true,
			memberCount: 1,
		});

		expect(res.allow).toBe(false);
		expect(res.shortCircuitReason).toBe("LOCKED_OR_DISABLED");
		expect(res.blockCategory).toBe("LOCKED_PERSONAL");
		expect(res.blockMessage).toContain("没有任何变化");
		expect(recordStandalone).toHaveBeenCalledWith(
			expect.objectContaining({
				actorType: "AGENT",
				action: "agent.gate.blocked",
				result: "DENIED",
				detail: { reason: "ACCOUNT_PENDING_DELETION" },
			}),
		);
	});

	it("组织账本数据锁 → 拦截并记 ORGANIZATION_DATA_LOCKED DENIED 审计", async () => {
		const { deps, recordStandalone } = makeDeps({
			resolve: vi.fn().mockResolvedValue({
				userDeleted: false,
				personalLock: null,
				organizationDeleted: false,
				organizationLock: { id: "dr_org", type: "CLEAR" },
			}),
		});

		const res = await evaluatePreDispatchGate(deps as never, {
			actor: baseOwner,
			conversationId: "conv_1",
			agentRunId: "run_lock_o",
			requestId: null,
			userContent: "查余额",
			explicitIntent: null,
			onboardingCompleted: true,
			orgToolsEnabled: true,
			memberCount: 2,
		});

		expect(res.allow).toBe(false);
		expect(res.blockCategory).toBe("LOCKED_ORGANIZATION");
		expect(recordStandalone).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "agent.gate.blocked",
				result: "DENIED",
				detail: { reason: "ORGANIZATION_DATA_LOCKED" },
			}),
		);
	});

	it("锁解析抛异常时严格 fail-closed（LOCK_CHECK_FAILED）并记 warn 与 DENIED 审计", async () => {
		const { deps, recordStandalone, warn } = makeDeps({
			resolve: vi.fn().mockRejectedValue(new Error("DB timeout")),
		});

		const res = await evaluatePreDispatchGate(deps as never, {
			actor: baseOwner,
			conversationId: "conv_1",
			agentRunId: "run_failclosed",
			requestId: null,
			userContent: "你好",
			explicitIntent: null,
			onboardingCompleted: true,
			orgToolsEnabled: true,
			memberCount: 1,
		});

		expect(res.allow).toBe(false);
		expect(res.shortCircuitReason).toBe("LOCKED_OR_DISABLED");
		expect(res.blockMessage).toContain("没有任何变化");
		expect(warn).toHaveBeenCalled();
		expect(recordStandalone).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "agent.gate.blocked",
				result: "DENIED",
				detail: { reason: "LOCK_CHECK_FAILED" },
			}),
		);
	});

	it("实时 Membership 失效（DISABLED/移除）→ 拦截并记 MEMBERSHIP_INVALID DENIED 审计", async () => {
		const { deps, recordStandalone } = makeDeps({
			findUnique: vi.fn().mockResolvedValue({ status: "DISABLED", role: "OWNER" }),
		});

		const res = await evaluatePreDispatchGate(deps as never, {
			actor: baseOwner,
			conversationId: "conv_1",
			agentRunId: "run_mem",
			requestId: null,
			userContent: "查看余额",
			explicitIntent: null,
			onboardingCompleted: true,
			orgToolsEnabled: true,
			memberCount: 2,
		});

		expect(res.allow).toBe(false);
		expect(res.blockCategory).toBe("MEMBERSHIP_INVALID");
		expect(recordStandalone).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "agent.gate.blocked",
				result: "DENIED",
				detail: { reason: "MEMBERSHIP_INVALID" },
			}),
		);
	});

	it("显式 plan_create 在 orgToolsEnabled=false 或 VIEWER 时均返回准确 stageSignal 并写 DENIED 审计", async () => {
		const disabledDeps = makeDeps();
		const disabledRes = await evaluatePreDispatchGate(disabledDeps.deps as never, {
			actor: baseOwner,
			conversationId: "conv_1",
			agentRunId: "run_off",
			requestId: null,
			userContent: "新建计划",
			explicitIntent: "plan_create",
			onboardingCompleted: true,
			orgToolsEnabled: false,
			memberCount: 1,
		});
		expect(disabledRes.allow).toBe(false);
		expect(disabledRes.stageSignal?.state).toBe("org_tools_disabled");
		expect(disabledDeps.recordStandalone).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "agent.gate.blocked",
				result: "DENIED",
				detail: expect.objectContaining({ reason: "AI_ORG_TOOLS_DISABLED" }),
			}),
		);

		const viewerDeps = makeDeps({
			findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE", role: "VIEWER" }),
		});
		const viewerRes = await evaluatePreDispatchGate(viewerDeps.deps as never, {
			actor: baseViewer,
			conversationId: "conv_1",
			agentRunId: "run_viewer",
			requestId: null,
			userContent: "调整计划",
			explicitIntent: "plan_adjust",
			onboardingCompleted: true,
			orgToolsEnabled: true,
			memberCount: 3,
		});
		expect(viewerRes.allow).toBe(false);
		expect(viewerRes.stageSignal?.state).toBe("noperm");
		expect(viewerDeps.recordStandalone).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "agent.gate.noperm",
				result: "DENIED",
				detail: expect.objectContaining({
					explicitIntent: "plan_adjust",
					role: "VIEWER",
				}),
			}),
		);
	});
});
