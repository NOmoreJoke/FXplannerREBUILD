import {
	finalAmountOf,
	getCurrency,
	impliedRate,
	receivedAmountOf,
	roundRateTo8,
} from "@fxplanner-new/money";
import { HttpException, Inject, Injectable, Logger } from "@nestjs/common";
import { type AgentProposal, Prisma } from "@prisma/client";
import {
	AuditService,
	recordDeniedAuditBestEffort,
} from "../audit/audit.service";
import { PermissionDeniedException } from "../authorization/authorization.errors";
import type {
	ActorContext,
	OrganizationRole,
	Permission,
} from "../authorization/authorization.types";
import { orgWhere } from "../authorization/organization-scope";
import { can } from "../authorization/permission-policy";
import { env } from "../config/env";
import {
	CorrectionService,
	CorrectionTargetNotFoundException,
} from "../correction/correction.service";
import type {
	CorrectionApplyResultDto,
	CorrectionRequestDto,
	CorrectionTargetTypeValue,
} from "../correction/dto/correction.dto";
import { OnboardingNotCompletedException } from "../onboarding/onboarding.service";
import { lockOrganizationForActor } from "../organization/default-organization";
import { resolveOrganizationPreferences } from "../organization/organization-preferences";
import type {
	AdjustPlanDto,
	AdjustPreviewDto,
	AdjustPreviewResultDto,
	CreatePlanDto,
	PlanDetailDto,
	PlanDto,
	SchedulePreviewResultDto,
} from "../plan/dto/plan.dto";
import {
	PlanInvalidTransitionException,
	PlanNotFoundException,
	PlanService,
} from "../plan/plan.service";
import {
	lockOrgLedgerAccounts,
	lockOrgPlanAccount,
	lockOrgPlanRow,
} from "../prisma/ledger-write-lock";
import { PrismaService } from "../prisma/prisma.service";
import { QUOTE_TTL_MS } from "../rate/rate.constants";
import { RateService } from "../rate/rate.service";
import type {
	CreateTransactionDto,
	TransactionDto,
} from "../transaction/dto/transaction.dto";
import { TransactionService } from "../transaction/transaction.service";
import type { CreateUsageDto, CreateUsageRespDto } from "../usage/dto/usage.dto";
import {
	UsagePlanInvalidTransitionException,
	UsagePlanNotFoundException,
	UsageService,
} from "../usage/usage.service";
import type {
	BatchDismissResultDto,
	ConfirmProposalDto,
	ListProposalsQueryDto,
	ProposalConfirmResultDto,
	ProposalPreviewEditResultDto,
	ProposalSummaryDto,
	ProposalViewDto,
	RecomputeProposalResultDto,
} from "./dto/proposal.dto";
import {
	ProposalActiveLimitExceededException,
	ProposalInvalidParamsException,
	ProposalInvalidTransitionException,
	ProposalNotFoundException,
	ProposalStaleException,
	ProposalUnsupportedKindException,
} from "./proposal.errors";
import {
	ACTIVE_PROPOSAL_STATUSES,
	areRevisionsEqual,
	buildSupersedeKey,
	computeFieldDiff,
	computePreviewDiff,
	evaluateProposalExpiry,
	isActiveProposalStatus,
	isImplementedProposalKind,
	isProposalKind,
	normalizeRevisionsMap,
	requiredPermissionForKind,
	type ImplementedProposalKind,
	type ProposalKind,
	type ProposalPreviewDiffItem,
	type ProposalStaleReason,
} from "./proposal-rules";

export interface CreatePendingProposalInput {
	kind: ProposalKind;
	conversationId?: string | null;
	messageId?: string | null;
	agentRunId?: string | null;
	supersedeKey?: string | null;
	inputPayload: Record<string, unknown>;
	quoteAt?: Date | null;
}

type ProposalSnapshotDb = Pick<
	Prisma.TransactionClient,
	| "agentProposal"
	| "ledgerRevision"
	| "plan"
	| "planAllocation"
	| "account"
	| "transaction"
	| "usageRecord"
	| "usageLotAllocation"
	| "initialHolding"
	| "organizationSettings"
	| "$queryRaw"
>;

type ConfirmTxOutcome =
	| { outcome: "EXPIRED" }
	| { outcome: "INVALIDATED"; reason: string }
	| {
			outcome: "STALE";
			staleReason: ProposalStaleReason;
			message: string;
			diff: ProposalPreviewDiffItem[];
			refreshedPreview: Record<string, unknown>;
			baseRevisions: Record<string, string>;
	  }
	| {
			outcome: "CONFIRMED";
			proposal: ProposalViewDto;
			committedPlan: PlanDto | null;
			committedPlanDetail: PlanDetailDto | null;
			committedTransaction: TransactionDto | null;
			committedUsage: CreateUsageRespDto | null;
			committedCorrection: CorrectionApplyResultDto | null;
			revisionRefreshed: boolean;
	  };

function resolveTargetInvalidatedReason(
	kind: ProposalKind,
	error: unknown,
): string | null {
	const code =
		error instanceof HttpException
			? asRecord(error.getResponse()).code
			: undefined;

	if (kind === "PLAN_ADJUST") {
		if (error instanceof PlanNotFoundException || code === "PLAN_NOT_FOUND") {
			return "原计划已不存在，本预演单已自动收起，账本没有任何额外变动";
		}
		if (
			error instanceof PlanInvalidTransitionException ||
			code === "PLAN_INVALID_TRANSITION"
		) {
			return "原计划状态已变更（例如已取消或不可再调整），本预演单已自动收起，账本没有任何额外变动";
		}
	}
	if (kind === "USAGE_RECORD") {
		if (
			error instanceof UsagePlanNotFoundException ||
			code === "PLAN_NOT_FOUND"
		) {
			return "原计划已不存在，本预演单已自动收起，账本没有任何额外变动";
		}
		if (
			error instanceof UsagePlanInvalidTransitionException ||
			code === "PLAN_INVALID_TRANSITION"
		) {
			return "原计划已取消或已完成，不可再记录使用，本预演单已自动收起，账本没有任何额外变动";
		}
	}
	if (kind === "TX_BUY") {
		if (code === "PLAN_NOT_FOUND") {
			return "关联计划已不存在，本预演单已自动收起，账本没有任何额外变动";
		}
	}
	if (kind === "CORRECTION_APPLY") {
		if (
			error instanceof CorrectionTargetNotFoundException ||
			code === "CORRECTION_TARGET_NOT_FOUND"
		) {
			return "原更正目标记录已不存在，本预演单已自动收起，账本没有任何额外变动";
		}
	}
	return null;
}

function isCorrectionTargetOrQuoteConflict(error: unknown): boolean {
	if (!(error instanceof HttpException)) {
		return false;
	}
	const code = asRecord(error.getResponse()).code;
	return (
		code === "CORRECTION_TARGET_CHANGED" || code === "CORRECTION_QUOTE_CHANGED"
	);
}

function asRecord(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return {};
	}
	return value as Record<string, unknown>;
}

function readOptionalTrimmedString(
	payload: Record<string, unknown>,
	key: string,
): string | undefined {
	const raw = payload[key];
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") {
		throw new ProposalInvalidParamsException(`${key} 必须是字符串`);
	}
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function readRequiredString(
	payload: Record<string, unknown>,
	key: string,
): string {
	const value = readOptionalTrimmedString(payload, key);
	if (!value) {
		throw new ProposalInvalidParamsException(`缺少必填参数 ${key}`);
	}
	return value;
}

function normalizeDateIsoParam(raw: string, field: string): string {
	const trimmed = raw.trim();
	if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
		return `${trimmed}T00:00:00.000Z`;
	}
	const parsed = new Date(trimmed);
	if (Number.isNaN(parsed.getTime())) {
		throw new ProposalInvalidParamsException(`${field} 日期格式非法`);
	}
	return new Date(
		Date.UTC(
			parsed.getUTCFullYear(),
			parsed.getUTCMonth(),
			parsed.getUTCDate(),
		),
	).toISOString();
}

function normalizeOptionalInt(
	raw: unknown,
	field: string,
): number | undefined {
	if (raw === undefined || raw === null || raw === "") return undefined;
	const num =
		typeof raw === "number"
			? raw
			: typeof raw === "string"
				? Number(raw.trim())
				: Number.NaN;
	if (!Number.isInteger(num)) {
		throw new ProposalInvalidParamsException(`${field} 必须是整数`);
	}
	return num;
}

function normalizeOptionalBoolean(
	raw: unknown,
	field: string,
): boolean | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "boolean") {
		throw new ProposalInvalidParamsException(`${field} 必须是布尔值`);
	}
	return raw;
}

function toProposalViewDto(row: AgentProposal): ProposalViewDto {
	return {
		id: row.id,
		organizationId: row.organizationId,
		conversationId: row.conversationId,
		messageId: row.messageId,
		agentRunId: row.agentRunId,
		createdById: row.createdById,
		confirmedById: row.confirmedById,
		kind: row.kind,
		status: row.status,
		invalidReason: row.invalidReason,
		supersedeKey: row.supersedeKey,
		inputPayload: asRecord(row.inputPayload),
		previewSnapshot: asRecord(row.previewSnapshot),
		baseRevisions: normalizeRevisionsMap(row.baseRevisions),
		targetVersion: row.targetVersion,
		quoteAt: row.quoteAt ? row.quoteAt.toISOString() : null,
		expiresAt: row.expiresAt.toISOString(),
		committedTargetType: row.committedTargetType,
		committedTargetId: row.committedTargetId,
		createdAt: row.createdAt.toISOString(),
		resolvedAt: row.resolvedAt ? row.resolvedAt.toISOString() : null,
	};
}

/**
 * 知禾 Agent 提案生命周期服务（Goal #7 W41；技术方案 §2 / PRD §3.1）。
 *
 * 铁律：
 * - 严格按 `(organizationId, createdById)` 隔离（本人起草、本人确认）；
 * - 严禁绕过人类确认写正式账本；确认时持 `lockOrganizationForActor` 与
 *   `pg_advisory_xact_lock` + 行锁同事务调用 PlanService.createInTx / adjustInTx 并写审计；
 * - 对 EXPIRED / INVALIDATED / STALE 的状态收敛必须在事务正常提交后由外层抛 409，
 *   禁止在抛出异常导致回滚的事务内更新状态。
 */
@Injectable()
export class ProposalService {
	private readonly logger = new Logger(ProposalService.name);

	constructor(
		@Inject(PrismaService) private readonly prisma: PrismaService,
		@Inject(AuditService) private readonly auditService: AuditService,
		@Inject(PlanService) private readonly planService: PlanService,
		@Inject(TransactionService)
		private readonly transactionService: TransactionService,
		@Inject(UsageService) private readonly usageService: UsageService,
		@Inject(CorrectionService)
		private readonly correctionService: CorrectionService,
		@Inject(RateService) private readonly rateService: RateService,
	) {}

	/** 读取组织内指定币种的最新账本修订号映射（缺省 "0"） */
	async readLedgerRevisions(
		db: Pick<Prisma.TransactionClient, "ledgerRevision">,
		organizationId: string,
		currencies: readonly string[],
	): Promise<Record<string, string>> {
		const unique = [
			...new Set(
				currencies
					.map((c) => c.trim().toUpperCase())
					.filter((c) => c.length > 0),
			),
		];
		if (unique.length === 0) return {};
		const rows = await db.ledgerRevision.findMany({
			where: {
				organizationId,
				currencyCode: { in: unique },
			},
			select: { currencyCode: true, revision: true },
		});
		const byCcy = new Map(
			rows.map((row) => [row.currencyCode, row.revision.toString()]),
		);
		const result: Record<string, string> = {};
		for (const ccy of unique) {
			result[ccy] = byCcy.get(ccy) ?? "0";
		}
		return result;
	}

	/** 由 Agent 工具写入 PENDING 提案（只读试算 + supersedeKey 替代 + 20 条上限校验） */
	async createPendingFromAgent(
		actor: ActorContext,
		params: CreatePendingProposalInput,
		requestId: string | null = null,
	): Promise<ProposalViewDto> {
		if (!isImplementedProposalKind(params.kind)) {
			throw new ProposalUnsupportedKindException(params.kind);
		}
		const requiredPerm = requiredPermissionForKind(params.kind);
		let deniedRole: OrganizationRole = actor.role;
		let deniedPermission: Permission = requiredPerm;
		const now = new Date();
		const ttlHours = env.AGENT_PROPOSAL_TTL_HOURS;
		const activeLimit = env.AGENT_PROPOSAL_ACTIVE_LIMIT;

		// W45 P1-1 / P1-5：所有外网取价（TX_BUY 参考价校验、初始持仓改币种历史回补）均在开启 Postgres 事务与拿锁前执行
		const canPrecheck =
			can(actor.role, "agent.draft") && can(actor.role, requiredPerm);
		let verifiedTxBuyQuote: Awaited<
			ReturnType<ProposalService["resolveReferenceRateForTxBuy"]>
		> | null = null;
		if (
			params.kind === "TX_BUY" &&
			params.quoteAt !== null &&
			params.quoteAt !== undefined &&
			canPrecheck
		) {
			const rawCurrency =
				typeof params.inputPayload.currencyCode === "string"
					? params.inputPayload.currencyCode.trim().toUpperCase()
					: "";
			const rawQty =
				typeof params.inputPayload.quantity === "string"
					? params.inputPayload.quantity.trim()
					: "";
			if (
				rawCurrency.length > 0 &&
				/^\d+(\.\d+)?$/.test(rawQty) &&
				Number(rawQty) > 0
			) {
				verifiedTxBuyQuote = await this.resolveReferenceRateForTxBuy(
					actor,
					rawCurrency,
					rawQty,
				);
			}
		} else if (params.kind === "CORRECTION_APPLY" && canPrecheck) {
			await this.warmCorrectionQuoteOutsideTx(actor, params.inputPayload);
		}

		try {
			return await this.prisma.$transaction(async (tx) => {
				const latestRole = await lockOrganizationForActor(tx, actor);
				if (!can(latestRole, "agent.draft")) {
					deniedRole = latestRole;
					deniedPermission = "agent.draft";
					throw new PermissionDeniedException();
				}
				if (!can(latestRole, requiredPerm)) {
					deniedRole = latestRole;
					deniedPermission = requiredPerm;
					throw new PermissionDeniedException();
				}

				// 串行化同用户同组织的活跃提案计数与 supersede 替换
				await this.lockUserProposals(tx, actor);
				await this.lazyExpireInTx(tx, actor, now);

				const preferences = await resolveOrganizationPreferences(
					tx,
					actor.organizationId,
				);
				if (!preferences) {
					throw new OnboardingNotCompletedException(
						"尚未完成首次建账，请先前往 /onboarding 完成建账后再试算预演单",
					);
				}

				if (params.conversationId) {
					const conv = await tx.aiConversation.findFirst({
						where: {
							id: params.conversationId,
							organizationId: actor.organizationId,
							userId: actor.userId,
						},
						select: { id: true },
					});
					if (!conv) {
						throw new ProposalInvalidParamsException(
							"关联会话不存在或不属于当前操作者与组织",
						);
					}
				}

				// I-4：严禁由 Agent 工具入参预置人类确认/乐观锁时间戳/版本字段
				const sanitizedInput: Record<string, unknown> = {
					...params.inputPayload,
					...(verifiedTxBuyQuote
						? {
								exchangeRate: verifiedTxBuyQuote.exchangeRate,
								principalAmount: verifiedTxBuyQuote.principalAmount,
								quantity: verifiedTxBuyQuote.quantity,
							}
						: {}),
				};
				delete sanitizedInput.confirmReopen;
				delete sanitizedInput.expectedUpdatedAt;
				delete sanitizedInput.baseVersion;
				delete sanitizedInput.baseUpdatedAt;
				delete sanitizedInput.expectedUsageImpact;
				delete sanitizedInput.previewQuoteKey;

				const effectiveQuoteAt = verifiedTxBuyQuote
					? verifiedTxBuyQuote.quoteAt
					: (params.quoteAt ?? null);
				const prepared = await this.buildProposalSnapshotInTx(tx, actor, {
					kind: params.kind,
					inputPayload: sanitizedInput,
					defaultPrepPreference: preferences.prepPreference,
					quoteAt: effectiveQuoteAt,
					...(verifiedTxBuyQuote
						? { existingSnapshot: verifiedTxBuyQuote.quoteMeta }
						: {}),
				});

				const targetIdForKey =
					params.kind === "PLAN_ADJUST" || params.kind === "USAGE_RECORD"
						? String(prepared.normalizedInput.planId ?? "")
						: params.kind === "CORRECTION_APPLY"
							? String(prepared.normalizedInput.targetId ?? "")
							: params.kind === "TX_BUY"
								? `${String(prepared.normalizedInput.currencyCode ?? "")}:${String(prepared.normalizedInput.quantity ?? "")}:${String(prepared.normalizedInput.principalAmount ?? "")}`
								: null;
				const supersedeKey =
					params.supersedeKey !== undefined
						? params.supersedeKey
						: buildSupersedeKey(
								params.conversationId,
								params.kind,
								targetIdForKey,
							);

				const remainingActiveCount = await tx.agentProposal.count({
					where: {
						organizationId: actor.organizationId,
						createdById: actor.userId,
						status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
						...(supersedeKey ? { NOT: { supersedeKey } } : {}),
					},
				});

				if (remainingActiveCount >= activeLimit) {
					const totalActive = await tx.agentProposal.count({
						where: {
							organizationId: actor.organizationId,
							createdById: actor.userId,
							status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
						},
					});
					throw new ProposalActiveLimitExceededException(
						activeLimit,
						totalActive,
					);
				}

				if (supersedeKey) {
					await tx.agentProposal.updateMany({
						where: {
							organizationId: actor.organizationId,
							createdById: actor.userId,
							supersedeKey,
							status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
						},
						data: {
							status: "SUPERSEDED",
							resolvedAt: now,
						},
					});
				}

				const expiresAt = new Date(now.getTime() + ttlHours * 3600 * 1000);
				const created = await tx.agentProposal.create({
					data: {
						organizationId: actor.organizationId,
						conversationId: params.conversationId ?? null,
						messageId: params.messageId ?? null,
						agentRunId: params.agentRunId ?? null,
						createdById: actor.userId,
						kind: params.kind,
						status: "PENDING",
						supersedeKey,
						inputPayload:
							prepared.normalizedInput as Prisma.InputJsonValue,
						previewSnapshot:
							prepared.previewSnapshot as Prisma.InputJsonValue,
						baseRevisions: prepared.baseRevisions as Prisma.InputJsonValue,
						targetVersion: prepared.targetVersion,
						quoteAt: effectiveQuoteAt,
						expiresAt,
					},
				});

				return toProposalViewDto(created);
			});
		} catch (error) {
			if (error instanceof PermissionDeniedException) {
				await recordDeniedAuditBestEffort(this.auditService, this.logger, {
					actor,
					role: deniedRole,
					required: deniedPermission,
					requestId,
				});
			}
			throw error;
		}
	}

	/** W42 助手消息落库同事务回填 proposal.messageId（仅限活跃提案） */
	async attachMessageIdInTx(
		tx: Prisma.TransactionClient,
		actor: Pick<ActorContext, "organizationId" | "userId">,
		proposalId: string,
		messageId: string,
	): Promise<void> {
		await tx.agentProposal.updateMany({
			where: {
				id: proposalId,
				organizationId: actor.organizationId,
				createdById: actor.userId,
				status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
			},
			data: { messageId },
		});
	}

	/** 列出本人在当前组织的提案（先惰性推进过期，严格隔离本人 + 当前组织） */
	async list(
		actor: ActorContext,
		query: ListProposalsQueryDto,
	): Promise<{ items: ProposalViewDto[] }> {
		const now = new Date();
		await this.lazyExpireStandalone(actor, now);
		const rows = await this.prisma.agentProposal.findMany({
			where: {
				...orgWhere(actor),
				createdById: actor.userId,
				...(query.status ? { status: query.status } : {}),
				...(query.conversationId
					? { conversationId: query.conversationId }
					: {}),
			},
			orderBy: [{ createdAt: "desc" }, { id: "desc" }],
			take: query.limit ?? 50,
		});
		return { items: rows.map(toProposalViewDto) };
	}

	/** 待确认角标摘要（PENDING + STALE 计数与上限） */
	async getSummary(actor: ActorContext): Promise<ProposalSummaryDto> {
		const now = new Date();
		await this.lazyExpireStandalone(actor, now);
		const [pendingCount, staleCount] = await Promise.all([
			this.prisma.agentProposal.count({
				where: {
					...orgWhere(actor),
					createdById: actor.userId,
					status: "PENDING",
				},
			}),
			this.prisma.agentProposal.count({
				where: {
					...orgWhere(actor),
					createdById: actor.userId,
					status: "STALE",
				},
			}),
		]);
		return {
			pendingCount,
			staleCount,
			activeCount: pendingCount + staleCount,
			activeLimit: env.AGENT_PROPOSAL_ACTIVE_LIMIT,
		};
	}

	/** 查询单条提案（本人 + 当前组织作用域，跨组织 / 他人提案统一 404） */
	async getById(actor: ActorContext, id: string): Promise<ProposalViewDto> {
		const now = new Date();
		await this.lazyExpireStandalone(actor, now);
		const row = await this.prisma.agentProposal.findFirst({
			where: {
				id,
				...orgWhere(actor),
				createdById: actor.userId,
			},
		});
		if (!row) {
			throw new ProposalNotFoundException();
		}
		return toProposalViewDto(row);
	}

	/**
	 * 原位微调只读重算（POST /api/organizations/current/proposals/:id/preview）：
	 * 严禁修改数据库账本或重调 LLM，仅校验权限与时效后调用只读 preview 返回最新试算对比。
	 */
	async previewEdit(
		actor: ActorContext,
		id: string,
		inputPatch: Record<string, unknown>,
		requestId: string | null = null,
	): Promise<ProposalPreviewEditResultDto> {
		const now = new Date();
		await this.lazyExpireStandalone(actor, now);

		const row = await this.prisma.agentProposal.findFirst({
			where: {
				id,
				...orgWhere(actor),
				createdById: actor.userId,
			},
		});
		if (!row) {
			throw new ProposalNotFoundException();
		}
		if (!isProposalKind(row.kind) || !isImplementedProposalKind(row.kind)) {
			throw new ProposalUnsupportedKindException(row.kind);
		}
		const requiredPerm = requiredPermissionForKind(row.kind);
		if (!can(actor.role, requiredPerm)) {
			await recordDeniedAuditBestEffort(this.auditService, this.logger, {
				actor,
				role: actor.role,
				required: requiredPerm,
				requestId,
			});
			throw new PermissionDeniedException();
		}
		if (!isActiveProposalStatus(row.status)) {
			throw new ProposalInvalidTransitionException(
				`当前预演单处于 ${row.status} 状态，已不可微调试算（你的账本没有任何变化）`,
			);
		}

		const originalInput = asRecord(row.inputPayload);
		const mergedInput = this.mergeEditableInput(
			row.kind,
			originalInput,
			inputPatch,
		);
		if (row.kind === "CORRECTION_APPLY") {
			await this.warmCorrectionQuoteOutsideTx(actor, mergedInput);
		}
		const preferences = await resolveOrganizationPreferences(
			this.prisma,
			actor.organizationId,
		);
		if (!preferences) {
			throw new OnboardingNotCompletedException(
				"尚未完成首次设置，请先前往 /onboarding 完成建账后再试算",
			);
		}
		const prepared = await this.buildProposalSnapshotInTx(this.prisma, actor, {
			kind: row.kind,
			inputPayload: mergedInput,
			defaultPrepPreference: preferences.prepPreference,
			quoteAt: row.quoteAt,
			existingSnapshot: asRecord(row.previewSnapshot),
		});

		const fieldDiff = computeFieldDiff(originalInput, prepared.normalizedInput);
		const previewDiff = computePreviewDiff(
			asRecord(row.previewSnapshot),
			prepared.previewSnapshot,
		);

		return {
			proposalId: row.id,
			kind: row.kind,
			inputPayload: prepared.normalizedInput,
			previewSnapshot: prepared.previewSnapshot,
			baseRevisions: prepared.baseRevisions,
			fieldDiff,
			previewDiff,
		};
	}

	/**
	 * 人工持锁确认入账（POST /api/organizations/current/proposals/:id/confirm）：
	 * - 事务外统一抛 409 异常，保证 EXPIRED / INVALIDATED / STALE 状态更新不被 Postgres 回滚；
	 * - 修订号变化但关键试算输出完全一致 → 静默刷新基准修订号并放行（revisionRefreshed=true）；
	 * - 有差异或未勾选 acknowledgedStale → 提交 STALE 状态与新旧 diff 并返回 409 PROPOSAL_STALE；
	 * - 无差异且校验通过 → 同事务调用 PlanService.*InTx 写入账本 + 更新 CONFIRMED + 写双审计。
	 */
	async confirm(
		actor: ActorContext,
		id: string,
		dto: ConfirmProposalDto,
		requestId: string | null = null,
	): Promise<ProposalConfirmResultDto> {
		const now = new Date();
		let deniedRole: OrganizationRole = actor.role;
		let deniedPermission: Permission = "agent.draft";

		// W45 P1-1：若确认对象为 CORRECTION_APPLY，在进入持锁写事务之前预热初始持仓改币种报价
		if (can(actor.role, "agent.draft") && can(actor.role, "correction.apply")) {
			const preRow = await this.prisma.agentProposal.findFirst({
				where: { id, ...orgWhere(actor), createdById: actor.userId },
				select: { kind: true, status: true, inputPayload: true },
			});
			if (
				preRow &&
				preRow.kind === "CORRECTION_APPLY" &&
				isActiveProposalStatus(preRow.status)
			) {
				const baseInput = asRecord(preRow.inputPayload);
				let effectiveInputForWarm = baseInput;
				try {
					effectiveInputForWarm = dto.inputPayload
						? this.mergeEditableInput(
								preRow.kind,
								baseInput,
								dto.inputPayload,
							)
						: baseInput;
				} catch (error) {
					if (!(error instanceof ProposalInvalidParamsException)) {
						throw error;
					}
				}
				await this.warmCorrectionQuoteOutsideTx(actor, effectiveInputForWarm);
			}
		}

		let outcome: ConfirmTxOutcome;
		try {
			outcome = await this.prisma.$transaction(async (tx) => {
				const latestRole = await lockOrganizationForActor(tx, actor);
				if (!can(latestRole, "agent.draft")) {
					deniedRole = latestRole;
					deniedPermission = "agent.draft";
					throw new PermissionDeniedException();
				}

				await tx.$queryRaw`
					SELECT id FROM agent_proposals
					WHERE id = ${id} AND organization_id = ${actor.organizationId}
					FOR UPDATE`;

				const proposal = await tx.agentProposal.findFirst({
					where: {
						id,
						...orgWhere(actor),
						createdById: actor.userId,
					},
				});
				if (!proposal) {
					throw new ProposalNotFoundException();
				}
				if (
					!isProposalKind(proposal.kind) ||
					!isImplementedProposalKind(proposal.kind)
				) {
					throw new ProposalUnsupportedKindException(proposal.kind);
				}

				const requiredPerm = requiredPermissionForKind(proposal.kind);
				if (!can(latestRole, requiredPerm)) {
					deniedRole = latestRole;
					deniedPermission = requiredPerm;
					throw new PermissionDeniedException();
				}

				if (!isActiveProposalStatus(proposal.status)) {
					throw new ProposalInvalidTransitionException(
						`当前预演单处于 ${proposal.status} 状态，不可重复确认（你的账本没有任何变化）`,
					);
				}

				const expiry = evaluateProposalExpiry(proposal, now, QUOTE_TTL_MS);
				if (expiry.isExpired) {
					await tx.agentProposal.updateMany({
						where: {
							id: proposal.id,
							...orgWhere(actor),
							createdById: actor.userId,
						},
						data: {
							status: "EXPIRED",
							resolvedAt: now,
						},
					});
					await this.auditService.recordInTx(tx, {
						organizationId: actor.organizationId,
						actorUserId: actor.userId,
						actorType: "USER",
						action: "proposal.expire",
						targetType: "agent_proposal",
						targetId: proposal.id,
						result: "SUCCESS",
						requestId,
						agentRunId: proposal.agentRunId,
						detail: {
							proposalId: proposal.id,
							containerExpired: expiry.containerExpired,
							quoteExpired: expiry.quoteExpired,
						},
					});
					return { outcome: "EXPIRED" };
				}

				const preferences = await resolveOrganizationPreferences(
					tx,
					actor.organizationId,
				);
				if (!preferences) {
					throw new OnboardingNotCompletedException(
						"尚未完成首次设置，请先前往 /onboarding 完成建账后再确认入账",
					);
				}

				const originalInput = asRecord(proposal.inputPayload);
				const effectiveRawInput = dto.inputPayload
					? this.mergeEditableInput(
							proposal.kind,
							originalInput,
							dto.inputPayload,
						)
					: originalInput;

				let prepared: {
					currencyCode: string;
					normalizedInput: Record<string, unknown>;
					previewSnapshot: Record<string, unknown>;
					baseRevisions: Record<string, string>;
					targetVersion: number | null;
					targetUpdatedChanged: boolean;
					reopenTriggered: boolean;
				};
				try {
					prepared = await this.prepareForConfirmInTx(tx, actor, {
						kind: proposal.kind,
						originalInput,
						effectiveInput: effectiveRawInput,
						defaultPrepPreference: preferences.prepPreference,
						storedTargetVersion: proposal.targetVersion,
						quoteAt: proposal.quoteAt,
						existingSnapshot: asRecord(proposal.previewSnapshot),
					});
				} catch (error) {
					const invalidatedReason = resolveTargetInvalidatedReason(
						proposal.kind,
						error,
					);
					if (invalidatedReason) {
						await tx.agentProposal.updateMany({
							where: {
								id: proposal.id,
								...orgWhere(actor),
								createdById: actor.userId,
							},
							data: {
								status: "INVALIDATED",
								invalidReason: invalidatedReason,
								resolvedAt: now,
							},
						});
						await this.auditService.recordInTx(tx, {
							organizationId: actor.organizationId,
							actorUserId: actor.userId,
							actorType: "USER",
							action: "proposal.invalidate",
							targetType: "agent_proposal",
							targetId: proposal.id,
							result: "SUCCESS",
							requestId,
							agentRunId: proposal.agentRunId,
							detail: { proposalId: proposal.id, reason: invalidatedReason },
						});
						return { outcome: "INVALIDATED", reason: invalidatedReason };
					}
					throw error;
				}

				const oldSnapshot = asRecord(proposal.previewSnapshot);
				const oldRevisions = normalizeRevisionsMap(proposal.baseRevisions);
				const fieldDiff = computeFieldDiff(
					originalInput,
					prepared.normalizedInput,
				);
				const userEdited = Object.keys(fieldDiff).length > 0;
				const previewDiff = computePreviewDiff(
					oldSnapshot,
					prepared.previewSnapshot,
				);
				const revisionsChanged = !areRevisionsEqual(
					oldRevisions,
					prepared.baseRevisions,
				);

				if (proposal.status === "STALE") {
					// 若已处于 STALE，须勾选确认；若期间账本再度变化导致输出再变或目标版本变化，再次退回最新 diff
					const snapshotDriftedAgain =
						(revisionsChanged && previewDiff.length > 0) ||
						prepared.targetUpdatedChanged;
					if (dto.acknowledgedStale !== true || snapshotDriftedAgain) {
						if (snapshotDriftedAgain || prepared.targetUpdatedChanged) {
							await tx.agentProposal.updateMany({
								where: {
									id: proposal.id,
									...orgWhere(actor),
									createdById: actor.userId,
								},
								data: {
									inputPayload:
										prepared.normalizedInput as Prisma.InputJsonValue,
									previewSnapshot:
										prepared.previewSnapshot as Prisma.InputJsonValue,
									baseRevisions:
										prepared.baseRevisions as Prisma.InputJsonValue,
									targetVersion: prepared.targetVersion,
								},
							});
						}
						return {
							outcome: "STALE",
							staleReason: prepared.targetUpdatedChanged
								? "TARGET_CHANGED"
								: "LEDGER_DRIFT",
							message: snapshotDriftedAgain
								? "账本刚刚再次发生更新，请重新核对最新试算数字"
								: "请先勾选「我已核对最新数字」后再确认记入账本",
							diff: previewDiff,
							refreshedPreview: prepared.previewSnapshot,
							baseRevisions: prepared.baseRevisions,
						};
					}
				} else if (revisionsChanged || prepared.targetUpdatedChanged) {
					if (previewDiff.length > 0 || prepared.targetUpdatedChanged) {
						const staleReason: ProposalStaleReason =
							prepared.targetUpdatedChanged
								? "TARGET_CHANGED"
								: "LEDGER_DRIFT";
						await tx.agentProposal.updateMany({
							where: {
								id: proposal.id,
								...orgWhere(actor),
								createdById: actor.userId,
							},
							data: {
								status: "STALE",
								inputPayload:
									prepared.normalizedInput as Prisma.InputJsonValue,
								previewSnapshot:
									prepared.previewSnapshot as Prisma.InputJsonValue,
								baseRevisions:
									prepared.baseRevisions as Prisma.InputJsonValue,
								targetVersion: prepared.targetVersion,
							},
						});
						return {
							outcome: "STALE",
							staleReason,
							message:
								"账本在你预览后发生了更新，请对比最新试算并勾选确认后再记入账本",
							diff: previewDiff,
							refreshedPreview: prepared.previewSnapshot,
							baseRevisions: prepared.baseRevisions,
						};
					}
				}

				const auditDetailExtra = {
					proposalId: proposal.id,
					userEdited,
					fieldDiff,
				};

				let committedPlan: PlanDto | null = null;
				let committedPlanDetail: PlanDetailDto | null = null;
				let committedTransaction: TransactionDto | null = null;
				let committedUsage: CreateUsageRespDto | null = null;
				let committedCorrection: CorrectionApplyResultDto | null = null;
				let committedTargetType: string;
				let committedTargetId: string;

				if (proposal.kind === "PLAN_CREATE") {
					const createDto = this.toCreatePlanDto(
						prepared.normalizedInput,
						proposal.agentRunId,
					);
					committedPlan = await this.planService.createInTx(
						tx,
						actor,
						createDto,
						{
							requestId,
							skipOrgLock: true,
							verifiedRole: latestRole,
							agentRunId: proposal.agentRunId,
							auditDetailExtra,
						},
					);
					committedTargetType = "plan";
					committedTargetId = committedPlan.id;
				} else if (proposal.kind === "PLAN_ADJUST") {
					const planId = readRequiredString(prepared.normalizedInput, "planId");
					if (
						prepared.reopenTriggered &&
						dto.acknowledgedReopen !== true &&
						dto.inputPayload?.confirmReopen !== true
					) {
						throw new ProposalInvalidParamsException(
							"已完成计划提高目标会重新开启该计划，请明确确认后提交",
						);
					}
					const adjustDto = this.toAdjustPlanDto(
						prepared.normalizedInput,
						dto.acknowledgedReopen,
					);
					committedPlanDetail = await this.planService.adjustInTx(
						tx,
						actor,
						planId,
						adjustDto,
						{
							requestId,
							skipOrgLock: true,
							verifiedRole: latestRole,
							agentRunId: proposal.agentRunId,
							auditDetailExtra,
						},
					);
					committedTargetType = "plan";
					committedTargetId = committedPlanDetail.id;
				} else if (proposal.kind === "TX_BUY") {
					const txDto = this.toCreateTransactionDto(prepared.normalizedInput);
					committedTransaction = await this.transactionService.createInTx(
						tx,
						actor,
						txDto,
						{
							requestId,
							skipOrgLock: true,
							verifiedRole: latestRole,
							agentRunId: proposal.agentRunId,
							auditDetailExtra,
						},
					);
					committedTargetType = "transaction";
					committedTargetId = committedTransaction.id;
				} else if (proposal.kind === "USAGE_RECORD") {
					const planId = readRequiredString(prepared.normalizedInput, "planId");
					const usageDto = this.toCreateUsageDto(prepared.normalizedInput);
					committedUsage = await this.usageService.createInTx(
						tx,
						actor,
						planId,
						usageDto,
						{
							requestId,
							skipOrgLock: true,
							verifiedRole: latestRole,
							agentRunId: proposal.agentRunId,
							auditDetailExtra,
						},
					);
					committedTargetType = "usage_record";
					committedTargetId = committedUsage.usage.id;
				} else {
					const correctionDto = this.toCorrectionRequestDto(
						prepared.normalizedInput,
					);
					try {
						committedCorrection = await this.correctionService.applyInTx(
							tx,
							actor,
							correctionDto,
							{
								requestId,
								skipOrgLock: true,
								verifiedRole: latestRole,
								agentRunId: proposal.agentRunId,
								auditDetailExtra,
							},
						);
					} catch (error) {
						if (!isCorrectionTargetOrQuoteConflict(error)) {
							throw error;
						}
						// D-S2-3：CORRECTION_TARGET_CHANGED / CORRECTION_QUOTE_CHANGED 统一落库 STALE 并在事务外抛 409 PROPOSAL_STALE
						const refreshedPrepared = await this.buildProposalSnapshotInTx(
							tx,
							actor,
							{
								kind: "CORRECTION_APPLY",
								inputPayload: effectiveRawInput,
								defaultPrepPreference: preferences.prepPreference,
							},
						);
						const freshDiff = computePreviewDiff(
							oldSnapshot,
							refreshedPrepared.previewSnapshot,
						);
						await tx.agentProposal.updateMany({
							where: {
								id: proposal.id,
								...orgWhere(actor),
								createdById: actor.userId,
							},
							data: {
								status: "STALE",
								inputPayload:
									refreshedPrepared.normalizedInput as Prisma.InputJsonValue,
								previewSnapshot:
									refreshedPrepared.previewSnapshot as Prisma.InputJsonValue,
								baseRevisions:
									refreshedPrepared.baseRevisions as Prisma.InputJsonValue,
								targetVersion: refreshedPrepared.targetVersion,
							},
						});
						return {
							outcome: "STALE",
							staleReason: "TARGET_CHANGED",
							message:
								"账本在你预览后发生了更新，请对比最新试算并勾选确认后再记入账本",
							diff: freshDiff,
							refreshedPreview: refreshedPrepared.previewSnapshot,
							baseRevisions: refreshedPrepared.baseRevisions,
						};
					}
					committedTargetType = "correction";
					committedTargetId = committedCorrection.correctionId;
				}

				await tx.agentProposal.updateMany({
					where: {
						id: proposal.id,
						...orgWhere(actor),
						createdById: actor.userId,
					},
					data: {
						status: "CONFIRMED",
						confirmedById: actor.userId,
						committedTargetType,
						committedTargetId,
						resolvedAt: now,
						inputPayload:
							prepared.normalizedInput as Prisma.InputJsonValue,
						previewSnapshot:
							prepared.previewSnapshot as Prisma.InputJsonValue,
						baseRevisions: prepared.baseRevisions as Prisma.InputJsonValue,
						targetVersion: prepared.targetVersion,
					},
				});

				await this.auditService.recordInTx(tx, {
					organizationId: actor.organizationId,
					actorUserId: actor.userId,
					actorType: "USER",
					action: "proposal.confirm",
					targetType: "agent_proposal",
					targetId: proposal.id,
					result: "SUCCESS",
					requestId,
					agentRunId: proposal.agentRunId,
					detail: {
						proposalId: proposal.id,
						agentRunId: proposal.agentRunId,
						kind: proposal.kind,
						committedTargetType,
						committedTargetId,
						userEdited,
						fieldDiff,
						revisionRefreshed:
							proposal.status === "PENDING" &&
							revisionsChanged &&
							previewDiff.length === 0 &&
							!prepared.targetUpdatedChanged,
					},
				});

				const updated = await tx.agentProposal.findFirstOrThrow({
					where: {
						id: proposal.id,
						...orgWhere(actor),
						createdById: actor.userId,
					},
				});

				return {
					outcome: "CONFIRMED",
					proposal: toProposalViewDto(updated),
					committedPlan,
					committedPlanDetail,
					committedTransaction,
					committedUsage,
					committedCorrection,
					revisionRefreshed:
						proposal.status === "PENDING" &&
						revisionsChanged &&
						previewDiff.length === 0 &&
						!prepared.targetUpdatedChanged,
				};
			});
		} catch (error) {
			if (error instanceof PermissionDeniedException) {
				await recordDeniedAuditBestEffort(this.auditService, this.logger, {
					actor,
					role: deniedRole,
					required: deniedPermission,
					requestId,
				});
			}
			throw error;
		}

		switch (outcome.outcome) {
			case "EXPIRED":
				throw new ProposalInvalidTransitionException(
					"预演单已超过时效，请按最新余额与牌价重新试算（你的账本没有任何变化）",
				);
			case "INVALIDATED":
				throw new ProposalInvalidTransitionException(outcome.reason);
			case "STALE":
				throw new ProposalStaleException({
					reason: outcome.staleReason,
					message: outcome.message,
					diff: outcome.diff,
					refreshedPreview: outcome.refreshedPreview,
					baseRevisions: outcome.baseRevisions,
				});
			case "CONFIRMED":
				return {
					proposal: outcome.proposal,
					committedPlan: outcome.committedPlan,
					committedPlanDetail: outcome.committedPlanDetail,
					committedTransaction: outcome.committedTransaction,
					committedUsage: outcome.committedUsage,
					committedCorrection: outcome.committedCorrection,
					revisionRefreshed: outcome.revisionRefreshed,
				};
		}
	}

	/** 收起单条活跃提案（PENDING / STALE → DISMISSED） */
	async dismiss(
		actor: ActorContext,
		id: string,
		requestId: string | null = null,
	): Promise<ProposalViewDto> {
		const now = new Date();
		let deniedRole: OrganizationRole = actor.role;
		try {
			return await this.prisma.$transaction(async (tx) => {
				const latestRole = await lockOrganizationForActor(tx, actor);
				if (!can(latestRole, "agent.draft")) {
					deniedRole = latestRole;
					throw new PermissionDeniedException();
				}
				await this.lazyExpireInTx(tx, actor, now);
				const proposal = await tx.agentProposal.findFirst({
					where: { id, ...orgWhere(actor), createdById: actor.userId },
				});
				if (!proposal) {
					throw new ProposalNotFoundException();
				}
				if (!isActiveProposalStatus(proposal.status)) {
					throw new ProposalInvalidTransitionException(
						`当前预演单处于 ${proposal.status} 状态，无需重复收起`,
					);
				}
				await tx.agentProposal.updateMany({
					where: {
						id: proposal.id,
						...orgWhere(actor),
						createdById: actor.userId,
						status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
					},
					data: { status: "DISMISSED", resolvedAt: now },
				});
				await this.auditService.recordInTx(tx, {
					organizationId: actor.organizationId,
					actorUserId: actor.userId,
					actorType: "USER",
					action: "proposal.dismiss",
					targetType: "agent_proposal",
					targetId: proposal.id,
					result: "SUCCESS",
					requestId,
					agentRunId: proposal.agentRunId,
					detail: { proposalId: proposal.id, kind: proposal.kind },
				});
				const updated = await tx.agentProposal.findFirstOrThrow({
					where: { id: proposal.id, ...orgWhere(actor), createdById: actor.userId },
				});
				return toProposalViewDto(updated);
			});
		} catch (error) {
			if (error instanceof PermissionDeniedException) {
				await recordDeniedAuditBestEffort(this.auditService, this.logger, {
					actor,
					role: deniedRole,
					required: "agent.draft",
					requestId,
				});
			}
			throw error;
		}
	}

	/** 批量收起不记（用于 20 条上限时的清理清单） */
	async batchDismiss(
		actor: ActorContext,
		ids: readonly string[],
		requestId: string | null = null,
	): Promise<BatchDismissResultDto> {
		const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
		if (uniqueIds.length === 0) {
			throw new ProposalInvalidParamsException("请至少选择一条预演单");
		}
		const now = new Date();
		let deniedRole: OrganizationRole = actor.role;
		try {
			return await this.prisma.$transaction(async (tx) => {
				const latestRole = await lockOrganizationForActor(tx, actor);
				if (!can(latestRole, "agent.draft")) {
					deniedRole = latestRole;
					throw new PermissionDeniedException();
				}
				await this.lazyExpireInTx(tx, actor, now);
				const candidates = await tx.agentProposal.findMany({
					where: {
						id: { in: uniqueIds },
						...orgWhere(actor),
						createdById: actor.userId,
						status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
					},
					select: { id: true },
				});
				const dismissedIds = candidates.map((c) => c.id);
				const dismissedSet = new Set(dismissedIds);
				const skippedIds = uniqueIds.filter((id) => !dismissedSet.has(id));

				if (dismissedIds.length > 0) {
					await tx.agentProposal.updateMany({
						where: {
							id: { in: dismissedIds },
							...orgWhere(actor),
							createdById: actor.userId,
							status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
						},
						data: { status: "DISMISSED", resolvedAt: now },
					});
					await this.auditService.recordInTx(tx, {
						organizationId: actor.organizationId,
						actorUserId: actor.userId,
						actorType: "USER",
						action: "proposal.batch_dismiss",
						targetType: "agent_proposal",
						targetId: dismissedIds[0] ?? null,
						result: "SUCCESS",
						requestId,
						detail: { dismissedIds, skippedCount: skippedIds.length },
					});
				}
				return {
					dismissedIds,
					dismissedCount: dismissedIds.length,
					skippedIds,
				};
			});
		} catch (error) {
			if (error instanceof PermissionDeniedException) {
				await recordDeniedAuditBestEffort(this.auditService, this.logger, {
					actor,
					role: deniedRole,
					required: "agent.draft",
					requestId,
				});
			}
			throw error;
		}
	}

	/**
	 * 重新按今天最新余额/牌价重算（POST /api/organizations/current/proposals/:id/recompute）：
	 * - STALE：原地刷新快照与基准修订号为最新并转为 PENDING；
	 * - EXPIRED / LEGACY：基于原参数按当前最新账本生成一张全新 PENDING 提案（受 20 条上限约束）。
	 */
	async recompute(
		actor: ActorContext,
		id: string,
		requestId: string | null = null,
	): Promise<RecomputeProposalResultDto> {
		const existing = await this.getById(actor, id);
		if (!isProposalKind(existing.kind) || !isImplementedProposalKind(existing.kind)) {
			throw new ProposalUnsupportedKindException(existing.kind);
		}
		const requiredPerm = requiredPermissionForKind(existing.kind);
		const kind = existing.kind;
		const now = new Date();
		const activeLimit = env.AGENT_PROPOSAL_ACTIVE_LIMIT;
		const ttlHours = env.AGENT_PROPOSAL_TTL_HOURS;
		let deniedRole: OrganizationRole = actor.role;
		let deniedPermission: Permission = requiredPerm;

		// 若为依赖实时参考价的 TX_BUY（quoteAt !== null），在开启 Postgres 事务持锁前先获取真实最新牌价，
		// 严禁伪造 quoteAt 或在事务持锁期间等外部网络 IO。
		let refreshedQuote:
			| {
					exchangeRate: string;
					principalAmount: string;
					quantity: string;
					quoteAt: Date;
					quoteMeta: {
						quoteSource: string;
						quoteObservedAt: string;
					};
			  }
			| null = null;
		const isRecomputableStatus =
			existing.status === "STALE" ||
			existing.status === "EXPIRED" ||
			existing.status === "LEGACY" ||
			existing.status === "PENDING";
		const canPrecheckRecompute =
			can(actor.role, "agent.draft") &&
			can(actor.role, requiredPerm) &&
			isRecomputableStatus;
		if (kind === "TX_BUY" && existing.quoteAt !== null && canPrecheckRecompute) {
			const existingInput = asRecord(existing.inputPayload);
			const currencyCode = readRequiredString(
				existingInput,
				"currencyCode",
			).toUpperCase();
			const existingQty = readRequiredString(existingInput, "quantity");
			refreshedQuote = await this.resolveReferenceRateForTxBuy(
				actor,
				currencyCode,
				existingQty,
			);
		} else if (kind === "CORRECTION_APPLY" && canPrecheckRecompute) {
			await this.warmCorrectionQuoteOutsideTx(
				actor,
				asRecord(existing.inputPayload),
			);
		}

		try {
			return await this.prisma.$transaction(async (tx) => {
				const latestRole = await lockOrganizationForActor(tx, actor);
				if (!can(latestRole, "agent.draft")) {
					deniedRole = latestRole;
					deniedPermission = "agent.draft";
					throw new PermissionDeniedException();
				}
				if (!can(latestRole, requiredPerm)) {
					deniedRole = latestRole;
					deniedPermission = requiredPerm;
					throw new PermissionDeniedException();
				}

				await this.lockUserProposals(tx, actor);
				await this.lazyExpireInTx(tx, actor, now);

				const proposal = await tx.agentProposal.findFirst({
					where: { id, ...orgWhere(actor), createdById: actor.userId },
				});
				if (!proposal) {
					throw new ProposalNotFoundException();
				}

				if (
					proposal.status !== "STALE" &&
					proposal.status !== "EXPIRED" &&
					proposal.status !== "LEGACY" &&
					proposal.status !== "PENDING"
				) {
					throw new ProposalInvalidTransitionException(
						`当前预演单处于 ${proposal.status} 状态，不可重新试算`,
					);
				}

				const preferences = await resolveOrganizationPreferences(
					tx,
					actor.organizationId,
				);
				if (!preferences) {
					throw new OnboardingNotCompletedException(
						"尚未完成首次建账，请先前往 /onboarding 完成建账后再试算",
					);
				}

				const rawRecomputeInput = refreshedQuote
					? {
							...asRecord(proposal.inputPayload),
							exchangeRate: refreshedQuote.exchangeRate,
							principalAmount: refreshedQuote.principalAmount,
							quantity: refreshedQuote.quantity,
						}
					: asRecord(proposal.inputPayload);
				const nextQuoteAt = refreshedQuote
					? refreshedQuote.quoteAt
					: proposal.quoteAt;

				const prepared = await this.buildProposalSnapshotInTx(tx, actor, {
					kind,
					inputPayload: rawRecomputeInput,
					defaultPrepPreference: preferences.prepPreference,
					quoteAt: nextQuoteAt,
					existingSnapshot: {
						...asRecord(proposal.previewSnapshot),
						...(refreshedQuote ? refreshedQuote.quoteMeta : {}),
					},
				});

				if (proposal.status === "STALE" || proposal.status === "PENDING") {
					const expiresAt = new Date(now.getTime() + ttlHours * 3600 * 1000);
					await tx.agentProposal.updateMany({
						where: {
							id: proposal.id,
							...orgWhere(actor),
							createdById: actor.userId,
						},
						data: {
							status: "PENDING",
							inputPayload:
								prepared.normalizedInput as Prisma.InputJsonValue,
							previewSnapshot:
								prepared.previewSnapshot as Prisma.InputJsonValue,
							baseRevisions:
								prepared.baseRevisions as Prisma.InputJsonValue,
							targetVersion: prepared.targetVersion,
							quoteAt: nextQuoteAt,
							expiresAt,
							resolvedAt: null,
						},
					});
					await this.auditService.recordInTx(tx, {
						organizationId: actor.organizationId,
						actorUserId: actor.userId,
						actorType: "USER",
						action: "proposal.recompute",
						targetType: "agent_proposal",
						targetId: proposal.id,
						result: "SUCCESS",
						requestId,
						agentRunId: proposal.agentRunId,
						detail: { proposalId: proposal.id, mode: "in_place" },
					});
					const refreshed = await tx.agentProposal.findFirstOrThrow({
						where: { id: proposal.id, ...orgWhere(actor), createdById: actor.userId },
					});
					return {
						proposal: toProposalViewDto(refreshed),
						replacedProposalId: null,
					};
				}

				// EXPIRED / LEGACY → 创建一张新 PENDING 提案（尊重 20 条活跃上限）
				const activeCount = await tx.agentProposal.count({
					where: {
						organizationId: actor.organizationId,
						createdById: actor.userId,
						status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
					},
				});
				if (activeCount >= activeLimit) {
					throw new ProposalActiveLimitExceededException(
						activeLimit,
						activeCount,
					);
				}

				const expiresAt = new Date(now.getTime() + ttlHours * 3600 * 1000);
				const created = await tx.agentProposal.create({
					data: {
						organizationId: actor.organizationId,
						conversationId: proposal.conversationId,
						messageId: proposal.messageId,
						agentRunId: proposal.agentRunId,
						createdById: actor.userId,
						kind,
						status: "PENDING",
						supersedeKey: proposal.supersedeKey,
						inputPayload:
							prepared.normalizedInput as Prisma.InputJsonValue,
						previewSnapshot:
							prepared.previewSnapshot as Prisma.InputJsonValue,
						baseRevisions:
							prepared.baseRevisions as Prisma.InputJsonValue,
						targetVersion: prepared.targetVersion,
						quoteAt: nextQuoteAt,
						expiresAt,
					},
				});
				await this.auditService.recordInTx(tx, {
					organizationId: actor.organizationId,
					actorUserId: actor.userId,
					actorType: "USER",
					action: "proposal.recompute",
					targetType: "agent_proposal",
					targetId: created.id,
					result: "SUCCESS",
					requestId,
					agentRunId: proposal.agentRunId,
					detail: {
						proposalId: created.id,
						replacedProposalId: proposal.id,
						mode: "clone",
					},
				});
				return {
					proposal: toProposalViewDto(created),
					replacedProposalId: proposal.id,
				};
			});
		} catch (error) {
			if (error instanceof PermissionDeniedException) {
				await recordDeniedAuditBestEffort(this.auditService, this.logger, {
					actor,
					role: deniedRole,
					required: deniedPermission,
					requestId,
				});
			}
			throw error;
		}
	}

	private async lockUserProposals(
		tx: Prisma.TransactionClient,
		actor: Pick<ActorContext, "organizationId" | "userId">,
	): Promise<void> {
		const lockKey = `proposal-user:${actor.organizationId}:${actor.userId}`;
		await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
	}

	private async lazyExpireStandalone(
		actor: Pick<ActorContext, "organizationId" | "userId">,
		now: Date,
	): Promise<void> {
		const quoteCutoff = new Date(now.getTime() - QUOTE_TTL_MS);
		await this.prisma.agentProposal.updateMany({
			where: {
				organizationId: actor.organizationId,
				createdById: actor.userId,
				status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
				OR: [
					{ expiresAt: { lte: now } },
					{ quoteAt: { lte: quoteCutoff } },
				],
			},
			data: {
				status: "EXPIRED",
				resolvedAt: now,
			},
		});
	}

	private async lazyExpireInTx(
		tx: Prisma.TransactionClient,
		actor: Pick<ActorContext, "organizationId" | "userId">,
		now: Date,
	): Promise<void> {
		const quoteCutoff = new Date(now.getTime() - QUOTE_TTL_MS);
		await tx.agentProposal.updateMany({
			where: {
				organizationId: actor.organizationId,
				createdById: actor.userId,
				status: { in: [...ACTIVE_PROPOSAL_STATUSES] },
				OR: [
					{ expiresAt: { lte: now } },
					{ quoteAt: { lte: quoteCutoff } },
				],
			},
			data: {
				status: "EXPIRED",
				resolvedAt: now,
			},
		});
	}

	private mergeEditableInput(
		kind: ImplementedProposalKind,
		original: Record<string, unknown>,
		patch: Record<string, unknown>,
	): Record<string, unknown> {
		const merged: Record<string, unknown> = { ...original };
		if (kind === "PLAN_CREATE") {
			const allowedKeys = new Set([
				"name",
				"targetCurrency",
				"targetAmount",
				"expectUseDate",
				"prepLeadDays",
				"pacePreference",
				"startDate",
				"allocatedAmount",
			]);
			for (const [k, v] of Object.entries(patch)) {
				if (allowedKeys.has(k) && v !== undefined) {
					merged[k] = v;
				}
			}
			return merged;
		}
		if (kind === "PLAN_ADJUST") {
			const allowedKeys = new Set([
				"newTargetAmount",
				"newAllocAmount",
				"pacePreference",
				"prepLeadDays",
				"startDate",
				"confirmReopen",
			]);
			for (const [k, v] of Object.entries(patch)) {
				if (allowedKeys.has(k) && v !== undefined) {
					merged[k] = v;
				}
			}
			return merged;
		}
		if (kind === "TX_BUY") {
			const allowedKeys = new Set([
				"currencyCode",
				"principalAmount",
				"exchangeRate",
				"quantity",
				"feeAmount",
				"transactedAt",
				"planId",
			]);
			for (const [k, v] of Object.entries(patch)) {
				if (allowedKeys.has(k) && v !== undefined) {
					merged[k] = v;
				}
			}
			return merged;
		}
		if (kind === "USAGE_RECORD") {
			const allowedKeys = new Set(["amount", "usedAt", "remark"]);
			for (const [k, v] of Object.entries(patch)) {
				if (allowedKeys.has(k) && v !== undefined) {
					merged[k] = v;
				}
			}
			return merged;
		}
		// CORRECTION_APPLY：targetType 与 targetId 不可变，仅允许调整 reason 与 changes
		if (patch.reason !== undefined) {
			merged.reason = patch.reason;
		}
		if (patch.changes !== undefined) {
			if (
				!patch.changes ||
				typeof patch.changes !== "object" ||
				Array.isArray(patch.changes)
			) {
				throw new ProposalInvalidParamsException("changes 必须是对象");
			}
			const baseChanges = asRecord(original.changes);
			const nextChanges: Record<string, unknown> = { ...baseChanges };
			for (const [ck, cv] of Object.entries(
				patch.changes as Record<string, unknown>,
			)) {
				if (cv !== undefined) {
					nextChanges[ck] = cv;
				}
			}
			merged.changes = nextChanges;
		}
		return merged;
	}

	private normalizeCreateInput(
		raw: Record<string, unknown>,
		defaultPrepPreference: string,
	): Record<string, unknown> {
		const targetCurrency = readRequiredString(raw, "targetCurrency").toUpperCase();
		const targetAmount = readRequiredString(raw, "targetAmount");
		const expectUseDate = normalizeDateIsoParam(
			readRequiredString(raw, "expectUseDate"),
			"expectUseDate",
		);
		const prepLeadDays = normalizeOptionalInt(raw.prepLeadDays, "prepLeadDays") ?? 3;
		const paceFromDefault =
			defaultPrepPreference === "cautious" ||
			defaultPrepPreference === "conservative"
				? "conservative"
				: defaultPrepPreference === "proactive" ||
						defaultPrepPreference === "aggressive"
					? "aggressive"
					: "balanced";
		const pacePreference =
			readOptionalTrimmedString(raw, "pacePreference") ?? paceFromDefault;
		const rawStartDate = readOptionalTrimmedString(raw, "startDate");
		const startDate = rawStartDate
			? normalizeDateIsoParam(rawStartDate, "startDate")
			: null;
		const allocatedAmount =
			readOptionalTrimmedString(raw, "allocatedAmount") ?? "0";
		const name = readOptionalTrimmedString(raw, "name") ?? null;
		return {
			name,
			targetCurrency,
			targetAmount,
			expectUseDate,
			prepLeadDays,
			pacePreference,
			startDate,
			allocatedAmount,
		};
	}

	private normalizeAdjustInput(raw: Record<string, unknown>): Record<string, unknown> {
		const planId = readRequiredString(raw, "planId");
		const newTargetAmount = readOptionalTrimmedString(raw, "newTargetAmount");
		const newAllocAmount = readOptionalTrimmedString(raw, "newAllocAmount");
		const pacePreference = readOptionalTrimmedString(raw, "pacePreference");
		const prepLeadDays = normalizeOptionalInt(raw.prepLeadDays, "prepLeadDays");
		let startDate: string | null | undefined;
		if (raw.startDate === null) {
			startDate = null;
		} else {
			const trimmed = readOptionalTrimmedString(raw, "startDate");
			if (trimmed) {
				startDate = normalizeDateIsoParam(trimmed, "startDate");
			}
		}
		const confirmReopen = normalizeOptionalBoolean(
			raw.confirmReopen,
			"confirmReopen",
		);
		const expectedUpdatedAt = readOptionalTrimmedString(raw, "expectedUpdatedAt");

		return {
			planId,
			...(newTargetAmount !== undefined ? { newTargetAmount } : {}),
			...(newAllocAmount !== undefined ? { newAllocAmount } : {}),
			...(pacePreference !== undefined ? { pacePreference } : {}),
			...(prepLeadDays !== undefined ? { prepLeadDays } : {}),
			...(startDate !== undefined ? { startDate } : {}),
			...(confirmReopen !== undefined ? { confirmReopen } : {}),
			...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
		};
	}

	private normalizeTxBuyInput(raw: Record<string, unknown>): Record<string, unknown> {
		const currencyCode = readRequiredString(raw, "currencyCode").toUpperCase();
		const principalAmount = readRequiredString(raw, "principalAmount");
		const exchangeRate = readRequiredString(raw, "exchangeRate");
		const quantity = readRequiredString(raw, "quantity");
		const transactedAt = normalizeDateIsoParam(
			readRequiredString(raw, "transactedAt"),
			"transactedAt",
		);
		let feeAmount: string | null = null;
		if (raw.feeAmount !== undefined && raw.feeAmount !== null) {
			feeAmount = readOptionalTrimmedString(raw, "feeAmount") ?? null;
		}
		const planId =
			raw.planId === null
				? null
				: (readOptionalTrimmedString(raw, "planId") ?? null);
		return {
			currencyCode,
			principalAmount,
			exchangeRate,
			quantity,
			feeAmount,
			transactedAt,
			planId,
		};
	}

	private normalizeUsageInput(raw: Record<string, unknown>): Record<string, unknown> {
		const planId = readRequiredString(raw, "planId");
		const amount = readRequiredString(raw, "amount");
		const usedAt = normalizeDateIsoParam(
			readRequiredString(raw, "usedAt"),
			"usedAt",
		);
		const remark =
			raw.remark === null
				? null
				: (readOptionalTrimmedString(raw, "remark") ?? null);
		return {
			planId,
			amount,
			usedAt,
			remark,
		};
	}

	private normalizeCorrectionInput(raw: Record<string, unknown>): {
		targetType: CorrectionTargetTypeValue;
		targetId: string;
		reason: string;
		changes: Record<string, unknown>;
	} {
		const targetTypeRaw = readRequiredString(raw, "targetType").toUpperCase();
		if (
			targetTypeRaw !== "TRANSACTION" &&
			targetTypeRaw !== "USAGE" &&
			targetTypeRaw !== "INITIAL_HOLDING"
		) {
			throw new ProposalInvalidParamsException(
				`targetType 必须是 TRANSACTION / USAGE / INITIAL_HOLDING 之一，收到：${targetTypeRaw}`,
			);
		}
		const targetId = readRequiredString(raw, "targetId");
		const reason = readRequiredString(raw, "reason");
		if (
			!raw.changes ||
			typeof raw.changes !== "object" ||
			Array.isArray(raw.changes)
		) {
			throw new ProposalInvalidParamsException("changes 必须是对象");
		}
		return {
			targetType: targetTypeRaw,
			targetId,
			reason,
			changes: { ...(raw.changes as Record<string, unknown>) },
		};
	}

	private toCreatePlanDto(
		normalized: Record<string, unknown>,
		agentRunId: string | null,
	): CreatePlanDto {
		return {
			name: typeof normalized.name === "string" ? normalized.name : undefined,
			targetCurrency: String(normalized.targetCurrency),
			targetAmount: String(normalized.targetAmount),
			expectUseDate: String(normalized.expectUseDate),
			prepLeadDays: Number(normalized.prepLeadDays ?? 3),
			pacePreference: String(normalized.pacePreference),
			startDate:
				typeof normalized.startDate === "string" ? normalized.startDate : null,
			allocatedAmount: String(normalized.allocatedAmount ?? "0"),
			...(agentRunId ? { agentRunId } : {}),
		};
	}

	private toAdjustPlanDto(
		normalized: Record<string, unknown>,
		acknowledgedReopen?: boolean,
	): AdjustPlanDto {
		const confirmReopen =
			acknowledgedReopen === true || normalized.confirmReopen === true;
		return {
			expectedUpdatedAt: String(normalized.expectedUpdatedAt),
			...(normalized.newTargetAmount !== undefined
				? { newTargetAmount: String(normalized.newTargetAmount) }
				: {}),
			...(normalized.newAllocAmount !== undefined
				? { newAllocAmount: String(normalized.newAllocAmount) }
				: {}),
			...(normalized.pacePreference !== undefined
				? { pacePreference: String(normalized.pacePreference) }
				: {}),
			...(normalized.prepLeadDays !== undefined
				? { prepLeadDays: Number(normalized.prepLeadDays) }
				: {}),
			...(normalized.startDate !== undefined
				? {
						startDate:
							normalized.startDate === null
								? null
								: String(normalized.startDate),
					}
				: {}),
			...(confirmReopen ? { confirmReopen: true } : {}),
		};
	}

	private toCreateTransactionDto(
		normalized: Record<string, unknown>,
	): CreateTransactionDto {
		return {
			currencyCode: String(normalized.currencyCode),
			principalAmount: String(normalized.principalAmount),
			exchangeRate: String(normalized.exchangeRate),
			quantity: String(normalized.quantity),
			...(normalized.feeAmount !== undefined && normalized.feeAmount !== null
				? { feeAmount: String(normalized.feeAmount) }
				: {}),
			transactedAt: String(normalized.transactedAt),
			...(typeof normalized.planId === "string"
				? { planId: normalized.planId }
				: {}),
		};
	}

	private toCreateUsageDto(
		normalized: Record<string, unknown>,
	): CreateUsageDto {
		return {
			amount: String(normalized.amount),
			usedAt: String(normalized.usedAt),
			...(typeof normalized.remark === "string"
				? { remark: normalized.remark }
				: {}),
		};
	}

	private toCorrectionRequestDto(
		normalized: Record<string, unknown>,
	): CorrectionRequestDto {
		return {
			targetType: normalized.targetType as CorrectionTargetTypeValue,
			targetId: String(normalized.targetId),
			reason: String(normalized.reason),
			changes: asRecord(normalized.changes),
			...(typeof normalized.baseVersion === "number"
				? { baseVersion: normalized.baseVersion }
				: {}),
			...(typeof normalized.baseUpdatedAt === "string"
				? { baseUpdatedAt: normalized.baseUpdatedAt }
				: {}),
			...(typeof normalized.expectedUsageImpact === "string"
				? { expectedUsageImpact: normalized.expectedUsageImpact }
				: {}),
			...(typeof normalized.previewQuoteKey === "string"
				? { previewQuoteKey: normalized.previewQuoteKey }
				: {}),
		};
	}

	/**
	 * 锁外/事务外预热初始持仓改币种的历史参考报价（W45 P1-1），避免持锁事务内触发 HTTP 回补或嵌套事务。
	 */
	private async warmCorrectionQuoteOutsideTx(
		actor: ActorContext,
		rawInput: Record<string, unknown>,
	): Promise<void> {
		if (rawInput.targetType !== "INITIAL_HOLDING") return;
		const targetId =
			typeof rawInput.targetId === "string" ? rawInput.targetId.trim() : "";
		if (!targetId) return;
		if (
			!rawInput.changes ||
			typeof rawInput.changes !== "object" ||
			Array.isArray(rawInput.changes)
		) {
			return;
		}
		await this.correctionService.warmHoldingCurrencyQuoteIfNeeded(actor, {
			targetType: "INITIAL_HOLDING",
			targetId,
			changes: rawInput.changes as Record<string, unknown>,
		});
	}

	/**
	 * 锁外/事务外校验并反查最新有效参考汇率（W45 P1-5 & P2-1）：
	 * - 严格从 `rateItem.validUntil` 反推 `confirmedAt = validUntil - QUOTE_TTL_MS`，禁止用 `now` 兜底伪造新鲜度；
	 * - 基于真实汇率联动计算三元组，保证落库前后满足 `assertSelfConsistent`。
	 */
	private async resolveReferenceRateForTxBuy(
		actor: ActorContext,
		currencyCode: string,
		existingQty: string,
	): Promise<{
		exchangeRate: string;
		principalAmount: string;
		quantity: string;
		quoteAt: Date;
		quoteMeta: {
			quoteSource: string;
			quoteObservedAt: string;
		};
	}> {
		const normalizedCurrency = currencyCode.trim().toUpperCase();
		const preferences = await resolveOrganizationPreferences(
			this.prisma,
			actor.organizationId,
		);
		if (!preferences) {
			throw new OnboardingNotCompletedException(
				"尚未完成首次建账，请先前往 /onboarding 完成建账后再试算",
			);
		}
		const latestResult = await this.rateService.getLatestForBooking(
			preferences.baseCurrency,
			[normalizedCurrency],
		);
		const rateItem =
			"items" in latestResult ? latestResult.items?.[0] : latestResult;
		if (!rateItem || !("rate" in rateItem)) {
			throw new ProposalInvalidParamsException(
				"当前无法获取最新参考汇率，请稍后重试或改用实际成交单据录入",
			);
		}
		const validUntilMs = Date.parse(rateItem.validUntil);
		const confirmedAtMs = validUntilMs - QUOTE_TTL_MS;
		if (!Number.isFinite(validUntilMs) || confirmedAtMs <= 0) {
			throw new ProposalInvalidParamsException(
				"参考汇率确认时间无效，请稍后重试或改用实际成交单据录入",
			);
		}
		const rawRateValue = rateItem.sellRate ?? rateItem.rate;
		const newRate = roundRateTo8(rawRateValue);
		const baseDp = getCurrency(preferences.baseCurrency)?.decimalPlaces ?? 2;
		const quoteDp = getCurrency(normalizedCurrency)?.decimalPlaces ?? 2;
		const recalcPrincipal = finalAmountOf(existingQty, newRate, baseDp);
		const matchesQty = receivedAmountOf(recalcPrincipal, newRate, quoteDp).eq(
			existingQty,
		);
		const matchesImplied = impliedRate(
			recalcPrincipal,
			existingQty,
			quoteDp,
		).eq(newRate);
		const finalQty =
			matchesQty || matchesImplied
				? existingQty
				: receivedAmountOf(recalcPrincipal, newRate, quoteDp).toFixed(quoteDp);
		return {
			exchangeRate: newRate.toFixed(8),
			principalAmount: recalcPrincipal.toFixed(baseDp),
			quantity: finalQty,
			quoteAt: new Date(confirmedAtMs),
			quoteMeta: {
				quoteSource: rateItem.source,
				quoteObservedAt: rateItem.observedAt,
			},
		};
	}

	private async buildProposalSnapshotInTx(
		db: ProposalSnapshotDb,
		actor: ActorContext,
		params: {
			kind: ImplementedProposalKind;
			inputPayload: Record<string, unknown>;
			defaultPrepPreference: string;
			quoteAt?: Date | null;
			existingSnapshot?: Record<string, unknown>;
		},
	): Promise<{
		currencyCode: string;
		normalizedInput: Record<string, unknown>;
		previewSnapshot: Record<string, unknown>;
		baseRevisions: Record<string, string>;
		targetVersion: number | null;
		reopenTriggered: boolean;
	}> {
		if (params.kind === "PLAN_CREATE") {
			const normalizedInput = this.normalizeCreateInput(
				params.inputPayload,
				params.defaultPrepPreference,
			);
			const currencyCode = String(normalizedInput.targetCurrency);
			const baseRevisions = await this.readLedgerRevisions(
				db,
				actor.organizationId,
				[currencyCode],
			);
			const preview: SchedulePreviewResultDto = await this.planService.preview(
				actor,
				this.toCreatePlanDto(normalizedInput, null),
				db,
			);
			const previewSnapshot: Record<string, unknown> = {
				kind: "PLAN_CREATE",
				name: normalizedInput.name ?? null,
				targetCurrency: currencyCode,
				targetAmount: new Prisma.Decimal(
					String(normalizedInput.targetAmount),
				).toFixed(4),
				allocatedAmount: new Prisma.Decimal(
					String(normalizedInput.allocatedAmount ?? "0"),
				).toFixed(4),
				expectUseDate: String(normalizedInput.expectUseDate),
				prepLeadDays: Number(normalizedInput.prepLeadDays),
				pacePreference: String(normalizedInput.pacePreference),
				startDate: normalizedInput.startDate ?? null,
				latestPrepDate: preview.latestPrepDate,
				installments: preview.installments,
				caps: preview.caps,
			};
			return {
				currencyCode,
				normalizedInput,
				previewSnapshot,
				baseRevisions,
				targetVersion: null,
				reopenTriggered: false,
			};
		}

		if (params.kind === "PLAN_ADJUST") {
			const normalizedAdjust = this.normalizeAdjustInput(params.inputPayload);
			const planId = String(normalizedAdjust.planId);
			const plan = await db.plan.findFirst({
				where: { id: planId, ...orgWhere(actor) },
				select: {
					id: true,
					name: true,
					targetCurrency: true,
					expectUseDate: true,
					status: true,
					updatedAt: true,
				},
			});
			if (!plan) {
				throw new PlanNotFoundException();
			}
			const baseRevisions = await this.readLedgerRevisions(
				db,
				actor.organizationId,
				[plan.targetCurrency],
			);
			const adjustDto: AdjustPreviewDto = {
				...(normalizedAdjust.newTargetAmount !== undefined
					? { newTargetAmount: String(normalizedAdjust.newTargetAmount) }
					: {}),
				...(normalizedAdjust.newAllocAmount !== undefined
					? { newAllocAmount: String(normalizedAdjust.newAllocAmount) }
					: {}),
				...(normalizedAdjust.pacePreference !== undefined
					? { pacePreference: String(normalizedAdjust.pacePreference) }
					: {}),
				...(normalizedAdjust.prepLeadDays !== undefined
					? { prepLeadDays: Number(normalizedAdjust.prepLeadDays) }
					: {}),
				...(normalizedAdjust.startDate !== undefined
					? {
							startDate:
								normalizedAdjust.startDate === null
									? null
									: String(normalizedAdjust.startDate),
						}
					: {}),
			};
			const adjustPreview: AdjustPreviewResultDto =
				await this.planService.previewAdjust(actor, planId, adjustDto, db);

			if (
				adjustPreview.reopen &&
				(normalizedAdjust.newAllocAmount !== undefined ||
					normalizedAdjust.pacePreference !== undefined ||
					normalizedAdjust.prepLeadDays !== undefined)
			) {
				throw new ProposalInvalidParamsException(
					"已完成计划重新开启只调整目标金额，不能同时修改分配总额、节奏或准备缓冲",
				);
			}

			// I-1：每次基于最新 plan 行构建快照时一律回填最新的 plan.updatedAt 乐观锁基准
			const finalInput: Record<string, unknown> = {
				...normalizedAdjust,
				expectedUpdatedAt: plan.updatedAt.toISOString(),
			};
			const previewSnapshot: Record<string, unknown> = {
				kind: "PLAN_ADJUST",
				planId: plan.id,
				planName: plan.name,
				targetCurrency: plan.targetCurrency,
				expectUseDate: plan.expectUseDate.toISOString(),
				planStatus: plan.status,
				adjustPreview,
			};
			return {
				currencyCode: plan.targetCurrency,
				normalizedInput: finalInput,
				previewSnapshot,
				baseRevisions,
				targetVersion: null,
				reopenTriggered: adjustPreview.reopen,
			};
		}

		if (params.kind === "TX_BUY") {
			const normalizedTx = this.normalizeTxBuyInput(params.inputPayload);
			const currencyCode = String(normalizedTx.currencyCode);
			const baseRevisions = await this.readLedgerRevisions(
				db,
				actor.organizationId,
				[currencyCode],
			);
			const txPreview = await this.transactionService.preview(
				actor,
				this.toCreateTransactionDto(normalizedTx),
				db,
			);
			const prevSnap = params.existingSnapshot ?? {};
			const quoteSource =
				typeof prevSnap.quoteSource === "string"
					? prevSnap.quoteSource
					: undefined;
			const quoteObservedAt =
				typeof prevSnap.quoteObservedAt === "string"
					? prevSnap.quoteObservedAt
					: undefined;
			const previewSnapshot: Record<string, unknown> = {
				kind: "TX_BUY",
				...txPreview,
				usedReferenceRate: Boolean(params.quoteAt),
				...(quoteSource ? { quoteSource } : {}),
				...(quoteObservedAt ? { quoteObservedAt } : {}),
			};
			return {
				currencyCode,
				normalizedInput: normalizedTx,
				previewSnapshot,
				baseRevisions,
				targetVersion: null,
				reopenTriggered: false,
			};
		}

		if (params.kind === "USAGE_RECORD") {
			const normalizedUsage = this.normalizeUsageInput(params.inputPayload);
			const planId = String(normalizedUsage.planId);
			const usagePreview = await this.usageService.preview(
				actor,
				planId,
				this.toCreateUsageDto(normalizedUsage),
				db,
			);
			const baseRevisions = await this.readLedgerRevisions(
				db,
				actor.organizationId,
				[usagePreview.currencyCode],
			);
			const previewSnapshot: Record<string, unknown> = {
				kind: "USAGE_RECORD",
				...usagePreview,
			};
			return {
				currencyCode: usagePreview.currencyCode,
				normalizedInput: normalizedUsage,
				previewSnapshot,
				baseRevisions,
				targetVersion: null,
				reopenTriggered: false,
			};
		}

		// CORRECTION_APPLY
		const baseCorrection = this.normalizeCorrectionInput(params.inputPayload);
		const inspected = await this.correctionService.inspectTargetInDb(
			actor,
			baseCorrection.targetType,
			baseCorrection.targetId,
			db,
		);
		const nextCurrency =
			typeof baseCorrection.changes.currencyCode === "string"
				? baseCorrection.changes.currencyCode.trim().toUpperCase()
				: null;
		const affectedCurrencies = nextCurrency
			? [inspected.currencyCode, nextCurrency]
			: [inspected.currencyCode];
		const baseRevisions = await this.readLedgerRevisions(
			db,
			actor.organizationId,
			affectedCurrencies,
		);
		const reqDto: CorrectionRequestDto = {
			targetType: baseCorrection.targetType,
			targetId: baseCorrection.targetId,
			reason: baseCorrection.reason,
			changes: baseCorrection.changes,
			...(baseCorrection.targetType === "INITIAL_HOLDING"
				? { baseUpdatedAt: inspected.updatedAtIso }
				: { baseVersion: inspected.version ?? 1 }),
		};
		const correctionPreview = await this.correctionService.preview(
			actor,
			reqDto,
			db,
			{ backfill: false },
		);
		const finalInput: Record<string, unknown> = {
			...baseCorrection,
			...(baseCorrection.targetType === "INITIAL_HOLDING"
				? { baseUpdatedAt: inspected.updatedAtIso }
				: { baseVersion: inspected.version ?? 1 }),
			...(correctionPreview.expectedUsageImpact
				? { expectedUsageImpact: correctionPreview.expectedUsageImpact }
				: {}),
			...(correctionPreview.holdingQuote?.confirmationKey
				? { previewQuoteKey: correctionPreview.holdingQuote.confirmationKey }
				: {}),
		};
		const previewSnapshot: Record<string, unknown> = {
			kind: "CORRECTION_APPLY",
			...correctionPreview,
		};
		return {
			currencyCode: inspected.currencyCode,
			normalizedInput: finalInput,
			previewSnapshot,
			baseRevisions,
			targetVersion: inspected.version,
			reopenTriggered: false,
		};
	}

	private async prepareForConfirmInTx(
		tx: Prisma.TransactionClient,
		actor: ActorContext,
		params: {
			kind: ImplementedProposalKind;
			originalInput: Record<string, unknown>;
			effectiveInput: Record<string, unknown>;
			defaultPrepPreference: string;
			storedTargetVersion: number | null;
			quoteAt: Date | null;
			existingSnapshot: Record<string, unknown>;
		},
	): Promise<{
		currencyCode: string;
		normalizedInput: Record<string, unknown>;
		previewSnapshot: Record<string, unknown>;
		baseRevisions: Record<string, string>;
		targetVersion: number | null;
		targetUpdatedChanged: boolean;
		reopenTriggered: boolean;
	}> {
		if (params.kind === "PLAN_CREATE") {
			const currencyCode = readRequiredString(
				params.effectiveInput,
				"targetCurrency",
			).toUpperCase();
			await lockOrgLedgerAccounts(tx, actor.organizationId, [currencyCode]);
			const built = await this.buildProposalSnapshotInTx(tx, actor, {
				kind: "PLAN_CREATE",
				inputPayload: params.effectiveInput,
				defaultPrepPreference: params.defaultPrepPreference,
			});
			return { ...built, targetUpdatedChanged: false };
		}

		if (params.kind === "PLAN_ADJUST") {
			const planId = readRequiredString(params.effectiveInput, "planId");
			if (!(await lockOrgPlanAccount(tx, actor, planId))) {
				throw new PlanNotFoundException();
			}
			const freshPlan = await tx.plan.findFirst({
				where: { id: planId, ...orgWhere(actor) },
				select: { updatedAt: true },
			});
			if (!freshPlan) {
				throw new PlanNotFoundException();
			}
			const storedUpdatedAt = readOptionalTrimmedString(
				params.originalInput,
				"expectedUpdatedAt",
			);
			const currentUpdatedAtIso = freshPlan.updatedAt.toISOString();
			const targetUpdatedChanged =
				storedUpdatedAt !== undefined && storedUpdatedAt !== currentUpdatedAtIso;

			const built = await this.buildProposalSnapshotInTx(tx, actor, {
				kind: "PLAN_ADJUST",
				inputPayload: {
					...params.effectiveInput,
					expectedUpdatedAt: currentUpdatedAtIso,
				},
				defaultPrepPreference: params.defaultPrepPreference,
			});
			return { ...built, targetUpdatedChanged };
		}

		if (params.kind === "TX_BUY") {
			const currencyCode = readRequiredString(
				params.effectiveInput,
				"currencyCode",
			).toUpperCase();
			await lockOrgLedgerAccounts(tx, actor.organizationId, [currencyCode]);
			const built = await this.buildProposalSnapshotInTx(tx, actor, {
				kind: "TX_BUY",
				inputPayload: params.effectiveInput,
				defaultPrepPreference: params.defaultPrepPreference,
				quoteAt: params.quoteAt,
				existingSnapshot: params.existingSnapshot,
			});
			return { ...built, targetUpdatedChanged: false };
		}

		if (params.kind === "USAGE_RECORD") {
			const planId = readRequiredString(params.effectiveInput, "planId");
			if (!(await lockOrgPlanAccount(tx, actor, planId))) {
				throw new UsagePlanNotFoundException();
			}
			if (!(await lockOrgPlanRow(tx, actor, planId))) {
				throw new UsagePlanNotFoundException();
			}
			const built = await this.buildProposalSnapshotInTx(tx, actor, {
				kind: "USAGE_RECORD",
				inputPayload: params.effectiveInput,
				defaultPrepPreference: params.defaultPrepPreference,
			});
			return { ...built, targetUpdatedChanged: false };
		}

		// CORRECTION_APPLY：先探测币种 → 按排序币种锁组织账户 → 锁内重读版本/时间戳对比 → 重算预览
		const parsed = this.normalizeCorrectionInput(params.effectiveInput);
		const preInspected = await this.correctionService.inspectTargetInDb(
			actor,
			parsed.targetType,
			parsed.targetId,
			tx,
		);
		const nextCcy =
			typeof parsed.changes.currencyCode === "string"
				? parsed.changes.currencyCode.trim().toUpperCase()
				: null;
		const lockCurrencies = nextCcy
			? [preInspected.currencyCode, nextCcy]
			: [preInspected.currencyCode];
		await lockOrgLedgerAccounts(tx, actor.organizationId, lockCurrencies);

		const freshInspected = await this.correctionService.inspectTargetInDb(
			actor,
			parsed.targetType,
			parsed.targetId,
			tx,
		);
		const built = await this.buildProposalSnapshotInTx(tx, actor, {
			kind: "CORRECTION_APPLY",
			inputPayload: params.effectiveInput,
			defaultPrepPreference: params.defaultPrepPreference,
		});

		const storedVersion =
			params.storedTargetVersion ??
			normalizeOptionalInt(params.originalInput.baseVersion, "baseVersion") ??
			null;
		const storedUpdatedAt = readOptionalTrimmedString(
			params.originalInput,
			"baseUpdatedAt",
		);
		const versionChanged =
			parsed.targetType !== "INITIAL_HOLDING" &&
			storedVersion !== null &&
			freshInspected.version !== storedVersion;
		const updatedAtChanged =
			parsed.targetType === "INITIAL_HOLDING" &&
			storedUpdatedAt !== undefined &&
			freshInspected.updatedAtIso !== storedUpdatedAt;
		const storedUsageImpact = readOptionalTrimmedString(
			params.originalInput,
			"expectedUsageImpact",
		);
		const nextUsageImpact = readOptionalTrimmedString(
			built.normalizedInput,
			"expectedUsageImpact",
		);
		const userEditedCorrectionInputs =
			readOptionalTrimmedString(params.originalInput, "reason") !==
				parsed.reason ||
			JSON.stringify(asRecord(params.originalInput.changes)) !==
				JSON.stringify(parsed.changes);
		const usageImpactChanged =
			parsed.targetType === "USAGE" &&
			!userEditedCorrectionInputs &&
			storedUsageImpact !== undefined &&
			nextUsageImpact !== undefined &&
			storedUsageImpact !== nextUsageImpact;
		const storedQuoteKey = readOptionalTrimmedString(
			params.originalInput,
			"previewQuoteKey",
		);
		const nextQuoteKey = readOptionalTrimmedString(
			built.normalizedInput,
			"previewQuoteKey",
		);
		const quoteKeyChanged =
			parsed.targetType === "INITIAL_HOLDING" &&
			storedQuoteKey !== undefined &&
			nextQuoteKey !== undefined &&
			storedQuoteKey !== nextQuoteKey;

		return {
			...built,
			targetUpdatedChanged:
				versionChanged ||
				updatedAtChanged ||
				usageImpactChanged ||
				quoteKeyChanged,
		};
	}
}
