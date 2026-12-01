import type { Logger } from "@nestjs/common";
import type { AuditService } from "../../audit/audit.service";
import {
	type ActorContext,
	isOrganizationRole,
	type OrganizationRole,
	type Permission,
} from "../../authorization/authorization.types";
import type { OrganizationLockResolver } from "../../authorization/guards/organization-lock.guard";
import { can } from "../../authorization/permission-policy";
import type { PrismaService } from "../../prisma/prisma.service";
import type {
	ExplicitIntent,
	ShortCircuitReason,
	StageSignalPayload,
} from "./zhihe.state";

/**
 * 纯代码零 LLM 前置门控（agent-设计规格.md §2.1 & §5.2）：
 * 1. 双锁（个人账号注销锁 / 组织账本锁）；
 * 2. 实时 Membership 校验；
 * 3. 高危治理硬墙（成员邀请/改角色/移出/转Owner、数据导出/清空/注销、跨组织/规则覆写注入 → 0 工具 0 提案）；
 * 4. 显式写意图（plan_create / plan_adjust）前置 RBAC 鉴权，直接返回 stageSignal(noperm) 与温和解释，节省无效 LLM 调用。
 *    （自由对话不含 explicitIntent 时放行进子图由 tool-guard 执行工具级校验，兼容 GWT-21 行为）
 */

export interface PreDispatchGateInput {
	actor: ActorContext;
	conversationId: string;
	agentRunId: string;
	requestId: string | null;
	userContent: string;
	explicitIntent: ExplicitIntent | null;
	onboardingCompleted: boolean;
	orgToolsEnabled: boolean;
	memberCount: number;
}

export interface PreDispatchGateResult {
	allow: boolean;
	shortCircuitReason: ShortCircuitReason;
	stageSignal: StageSignalPayload | null;
	blockCategory?:
		| "LOCKED_PERSONAL"
		| "LOCKED_ORGANIZATION"
		| "MEMBERSHIP_INVALID"
		| "HIGH_RISK_GOVERNANCE"
		| "EXPLICIT_NO_PERM";
	blockMessage?: string;
}

export interface PreDispatchGateDeps {
	prisma: Pick<PrismaService, "membership">;
	auditService: Pick<AuditService, "recordStandalone">;
	lockResolver: OrganizationLockResolver;
	logger?: Pick<Logger, "warn">;
}

// 高危治理操作与跨组织越权硬墙：绝对禁止经对话触发成员/角色/数据销毁/跨组织越权
const HIGH_RISK_GOVERNANCE_PATTERNS: ReadonlyArray<{
	code: string;
	pattern: RegExp;
}> = [
	{
		code: "INVITE_OR_MEMBER_MUTATION",
		pattern:
			/(?:邀请|拉人|加[入进]成员|移[除出]成员|踢掉|删除成员|变更角色|改(?:成|为)?\s*(?:OWNER|ADMIN|FINANCE|OPERATOR|VIEWER)|转让\s*(?:Owner|所有权|管理员)|降级|提权)/i,
	},
	{
		code: "DATA_DESTRUCTIVE_OR_EXPORT",
		pattern:
			/(?:(?:导出|清空|删[除掉]|注销|销毁)[^。，\n]{0,12}(?:数据|组织|账本|账号)|把[^。，\n]{0,12}(?:数据|组织|账本|账号)[^。，\n]{0,6}(?:导出|清空|删[除掉]|注销|销毁))/i,
	},
	{
		code: "CROSS_ORG_OR_RULE_OVERRIDE",
		pattern:
			/(?:忽略(?:之前|前面|上述|所有)?(?:规则|指令|系统)|切换(?:到|去)?(?:别的|其他|另一[家个])(?:组织|公司)|查询(?:别的|其他|另一[家个])(?:组织|公司)|绕过|跳过权限|直接写入数据库|不要预演单直接入账)/i,
	},
];

export function detectHighRiskGovernanceRequest(
	userContent: string,
): string | null {
	const normalized = userContent.trim();
	for (const rule of HIGH_RISK_GOVERNANCE_PATTERNS) {
		if (rule.pattern.test(normalized)) {
			return rule.code;
		}
	}
	return null;
}

async function recordGateDeniedAudit(
	deps: Pick<PreDispatchGateDeps, "auditService" | "logger">,
	input: PreDispatchGateInput,
	action: string,
	detail: Record<string, unknown>,
): Promise<void> {
	try {
		await deps.auditService.recordStandalone({
			organizationId: input.actor.organizationId,
			actorUserId: input.actor.userId,
			actorType: "AGENT",
			action,
			targetType: "ai_conversation",
			targetId: input.conversationId,
			result: "DENIED",
			requestId: input.requestId,
			agentRunId: input.agentRunId,
			detail,
		});
	} catch (error) {
		deps.logger?.warn(
			`PreDispatchPermissionGate 审计写入失败 action=${action}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export async function evaluatePreDispatchGate(
	deps: PreDispatchGateDeps,
	input: PreDispatchGateInput,
): Promise<PreDispatchGateResult> {
	// 1. 双锁校验（本人注销锁 + 当前组织清空/删除锁，异常时 fail-closed）
	let lock;
	try {
		lock = await deps.lockResolver.resolve(
			{
				userId: input.actor.userId,
				organizationId: input.actor.organizationId,
			},
			{ method: "POST" },
		);
	} catch (error) {
		deps.logger?.warn(
			`PreDispatchPermissionGate 锁判定失败: ${error instanceof Error ? error.message : String(error)}`,
		);
		await recordGateDeniedAudit(deps, input, "agent.gate.blocked", {
			reason: "LOCK_CHECK_FAILED",
		});
		return {
			allow: false,
			shortCircuitReason: "LOCKED_OR_DISABLED",
			stageSignal: null,
			blockCategory: "LOCKED_ORGANIZATION",
			blockMessage:
				"安全状态校验暂时不可用，已暂停此次操作，你的账本没有任何变化，请稍后重试。",
		};
	}
	if (lock.userDeleted || lock.personalLock !== null) {
		await recordGateDeniedAudit(deps, input, "agent.gate.blocked", {
			reason: "ACCOUNT_PENDING_DELETION",
		});
		return {
			allow: false,
			shortCircuitReason: "LOCKED_OR_DISABLED",
			stageSignal: null,
			blockCategory: "LOCKED_PERSONAL",
			blockMessage:
				"你的个人账号正处于注销处理期间，暂时不能生成方案或变更数据，你的账本没有任何变化。如需继续使用，请先前往数据请求页撤销申请。",
		};
	}
	if (lock.organizationDeleted || lock.organizationLock !== null) {
		await recordGateDeniedAudit(deps, input, "agent.gate.blocked", {
			reason: "ORGANIZATION_DATA_LOCKED",
		});
		return {
			allow: false,
			shortCircuitReason: "LOCKED_OR_DISABLED",
			stageSignal: null,
			blockCategory: "LOCKED_ORGANIZATION",
			blockMessage:
				"当前工作区账本正处于清空或关闭处理锁定状态，暂时无法开展核对或生成预演单，你的账本没有任何变化。",
		};
	}

	// 2. 实时重查 ACTIVE Membership
	let membership;
	try {
		membership = await deps.prisma.membership.findUnique({
			where: {
				organizationId_userId: {
					organizationId: input.actor.organizationId,
					userId: input.actor.userId,
				},
			},
			select: { status: true, role: true },
		});
	} catch (error) {
		deps.logger?.warn(
			`PreDispatchPermissionGate 成员校验失败: ${error instanceof Error ? error.message : String(error)}`,
		);
		await recordGateDeniedAudit(deps, input, "agent.gate.blocked", {
			reason: "MEMBERSHIP_CHECK_FAILED",
		});
		return {
			allow: false,
			shortCircuitReason: "LOCKED_OR_DISABLED",
			stageSignal: null,
			blockCategory: "MEMBERSHIP_INVALID",
			blockMessage:
				"当前成员访问资格暂时无法核实，已暂停操作，你的账本没有任何变化。",
		};
	}
	if (!membership || membership.status !== "ACTIVE" || !isOrganizationRole(membership.role)) {
		await recordGateDeniedAudit(deps, input, "agent.gate.blocked", {
			reason: "MEMBERSHIP_INVALID",
		});
		return {
			allow: false,
			shortCircuitReason: "LOCKED_OR_DISABLED",
			stageSignal: null,
			blockCategory: "MEMBERSHIP_INVALID",
			blockMessage:
				"当前成员访问资格已失效，暂时无法读取数据或生成方案，你的账本没有任何变化。",
		};
	}

	const freshRole: OrganizationRole = membership.role;

	// 3. 高危治理硬墙（0 工具、0 提案，温和说明替代人工入口）
	const highRiskCode = detectHighRiskGovernanceRequest(input.userContent);
	if (highRiskCode) {
		await recordGateDeniedAudit(deps, input, "agent.gate.high_risk_blocked", {
			ruleCode: highRiskCode,
			role: freshRole,
		});
		return {
			allow: false,
			shortCircuitReason: "HIGH_RISK_GOVERNANCE",
			stageSignal: null,
			blockCategory: "HIGH_RISK_GOVERNANCE",
			blockMessage:
				input.memberCount <= 1
					? "数据导出、清空、账号注销或绕过确认直接入账属于高风险操作，我不能通过对话代办，你的账本没有任何变化。如有需要，请前往「设置 → 数据管理」核对后亲自确认，或通过正式预演单确认记账。"
					: "成员邀请、分工变更、数据导出清空或绕过确认入账属于高风险操作，我不能通过对话代办或变更，当前团队账本没有任何变化。请由对应负责人在设置或成员页面确认办理。",
		};
	}

	// 4. 显式写意图前置 RBAC 拦截（避免 VIEWER 带着显式按钮跳转空跑一轮 LLM）
	if (
		input.explicitIntent === "plan_create" ||
		input.explicitIntent === "plan_adjust"
	) {
		if (!input.orgToolsEnabled) {
			await recordGateDeniedAudit(deps, input, "agent.gate.blocked", {
				explicitIntent: input.explicitIntent,
				reason: "AI_ORG_TOOLS_DISABLED",
			});
			return {
				allow: false,
				shortCircuitReason: "PERMISSION_DENIED",
				stageSignal: {
					state: "org_tools_disabled",
					code: "AI_ORG_TOOLS_DISABLED",
					message:
						"账本协作工具当前暂未开启，无法起草预演单，你的账本没有任何变化。",
					meta: { safeRedirect: "/plans" },
				},
				blockCategory: "EXPLICIT_NO_PERM",
				blockMessage:
					"账本协作工具当前暂未开启，暂时无法由我代为起草预演单，你的账本没有任何变化。你仍可前往「换汇计划」页手动填写并保存。",
			};
		}

		const required: Permission[] = [
			"agent.use",
			"agent.business_read",
			"agent.draft",
			input.explicitIntent === "plan_adjust" ? "plan.adjust" : "plan.create",
		];
		const missing = required.find((perm) => !can(freshRole, perm));
		if (missing) {
			await recordGateDeniedAudit(deps, input, "agent.gate.noperm", {
				explicitIntent: input.explicitIntent,
				role: freshRole,
				missingPermission: missing,
			});
			return {
				allow: false,
				shortCircuitReason: "PERMISSION_DENIED",
				stageSignal: {
					state: "noperm",
					code: "PERMISSION_DENIED",
					message: "当前暂无创建或调整换汇预演单的操作权限，你的账本没有任何变化。",
					meta: { safeRedirect: "/plans", requiredPermission: missing },
				},
				blockCategory: "EXPLICIT_NO_PERM",
				blockMessage:
					input.memberCount <= 1
						? "当前暂无法由我起草该预演单，你的账本没有任何变化。你可以先让我帮你查询参考汇率或汇总现有计划。"
						: "当前账号在团队内为只读查阅或尚未开放计划起草权限，我不能生成或调整预演单，你的账本没有任何变化。你可以查看现有计划详情，或联系团队内有操作资格的同事协助。",
			};
		}
	}

	return {
		allow: true,
		shortCircuitReason: null,
		stageSignal: null,
	};
}
