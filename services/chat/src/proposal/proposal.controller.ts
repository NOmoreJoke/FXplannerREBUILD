import {
	Body,
	Controller,
	Get,
	HttpCode,
	HttpStatus,
	Inject,
	Param,
	Post,
	Query,
	Req,
	UseGuards,
} from "@nestjs/common";
import {
	ApiBadRequestResponse,
	ApiBearerAuth,
	ApiBody,
	ApiConflictResponse,
	ApiExtraModels,
	ApiForbiddenResponse,
	ApiNotFoundResponse,
	ApiOkResponse,
	ApiOperation,
	ApiTags,
} from "@nestjs/swagger";
import type { Request } from "express";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import type { ActorContext } from "../authorization/authorization.types";
import { CurrentActor } from "../authorization/decorators/current-actor.decorator";
import { RequiresPermission } from "../authorization/decorators/requires-permission.decorator";
import { OrganizationContextGuard } from "../authorization/guards/organization-context.guard";
import { OrganizationLockGuard } from "../authorization/guards/organization-lock.guard";
import { PermissionGuard } from "../authorization/guards/permission.guard";
import { extractRequestId } from "../authorization/request-id";
import {
	CorrectionApplyResultDto,
	CorrectionPreviewDto,
} from "../correction/dto/correction.dto";
import {
	AdjustCapsDto,
	AdjustImpactDto,
	AdjustPreviewResultDto,
	AllocatableCapsDto,
	PlanAdjustSnapshotDto,
	PlanChangeLogDto,
	PlanDetailDto,
	PlanDto,
	PlanInstallmentDto,
} from "../plan/dto/plan.dto";
import {
	TransactionDto,
	TransactionPreviewDto,
} from "../transaction/dto/transaction.dto";
import {
	CreateUsageRespDto,
	PlanFundSummaryDto,
	UsageDto,
	UsagePreviewDto,
	UsagePreviewLotSliceDto,
} from "../usage/dto/usage.dto";
import {
	BatchDismissProposalsDto,
	BatchDismissResultDto,
	ConfirmProposalDto,
	ListProposalsQueryDto,
	PreviewEditProposalDto,
	ProposalConfirmResultDto,
	ProposalErrorDto,
	ProposalLimitDataDto,
	ProposalLimitErrorDto,
	ProposalListDto,
	ProposalPreviewDiffItemDto,
	ProposalPreviewEditResultDto,
	ProposalStaleDataDto,
	ProposalStaleErrorDto,
	ProposalSummaryDto,
	ProposalViewDto,
	RecomputeProposalResultDto,
} from "./dto/proposal.dto";
import { ProposalService } from "./proposal.service";

/**
 * 知禾 Agent 提案控制器（Goal #7 W41；技术方案 §2）。
 *
 * 守卫链铁律：JwtAuthGuard → OrganizationContextGuard → OrganizationLockGuard → PermissionGuard。
 * 只读/角标端点仅需 agent.use；微调/确认/收起/重算写入态统一要求 agent.draft，
 * 并由 ProposalService 锁内再校验对应业务权限（plan.create / plan.adjust 等）。
 */
@ApiTags("Proposals")
@ApiBearerAuth()
@ApiExtraModels(
	ProposalViewDto,
	ProposalListDto,
	ProposalSummaryDto,
	ListProposalsQueryDto,
	PreviewEditProposalDto,
	ProposalPreviewEditResultDto,
	ProposalPreviewDiffItemDto,
	ConfirmProposalDto,
	ProposalConfirmResultDto,
	BatchDismissProposalsDto,
	BatchDismissResultDto,
	RecomputeProposalResultDto,
	ProposalErrorDto,
	ProposalStaleDataDto,
	ProposalStaleErrorDto,
	ProposalLimitDataDto,
	ProposalLimitErrorDto,
	PlanDto,
	PlanDetailDto,
	PlanInstallmentDto,
	AllocatableCapsDto,
	PlanChangeLogDto,
	AdjustPreviewResultDto,
	AdjustCapsDto,
	AdjustImpactDto,
	PlanAdjustSnapshotDto,
	TransactionDto,
	TransactionPreviewDto,
	UsageDto,
	PlanFundSummaryDto,
	CreateUsageRespDto,
	UsagePreviewDto,
	UsagePreviewLotSliceDto,
	CorrectionApplyResultDto,
	CorrectionPreviewDto,
)
@ApiForbiddenResponse({
	description: "403 PERMISSION_DENIED 或双锁阻断",
	type: ProposalErrorDto,
})
@ApiNotFoundResponse({
	description: "404 PROPOSAL_NOT_FOUND 或 ORGANIZATION_NOT_FOUND",
	type: ProposalErrorDto,
})
@Controller("organizations/current/proposals")
@UseGuards(
	JwtAuthGuard,
	OrganizationContextGuard,
	OrganizationLockGuard,
	PermissionGuard,
)
export class ProposalController {
	constructor(
		@Inject(ProposalService) private readonly proposalService: ProposalService,
	) {}

	@Get()
	@RequiresPermission("agent.use")
	@ApiOperation({
		summary: "列出本人在当前组织的预演单（按创建时间倒序）",
		description: "只返回当前操作者在当前组织发起的提案，读前自动推进过期状态。",
	})
	@ApiOkResponse({
		description: "获取成功",
		schema: {
			properties: {
				success: { type: "boolean", example: true },
				data: { $ref: "#/components/schemas/ProposalListDto" },
				message: { type: "string" },
			},
		},
	})
	async list(
		@CurrentActor() actor: ActorContext,
		@Query() query: ListProposalsQueryDto,
	) {
		const data = await this.proposalService.list(actor, query);
		return { success: true, data, message: "预演单列表获取成功" };
	}

	@Get("summary")
	@RequiresPermission("agent.use")
	@ApiOperation({
		summary: "获取当前组织本人待确认预演单角标计数",
		description: "返回 PENDING / STALE / 总活跃数与 20 条上限，供顶栏角标轮询。",
	})
	@ApiOkResponse({
		description: "获取成功",
		schema: {
			properties: {
				success: { type: "boolean", example: true },
				data: { $ref: "#/components/schemas/ProposalSummaryDto" },
				message: { type: "string" },
			},
		},
	})
	async summary(@CurrentActor() actor: ActorContext) {
		const data = await this.proposalService.getSummary(actor);
		return { success: true, data, message: "预演单摘要获取成功" };
	}

	@Get(":id")
	@RequiresPermission("agent.use")
	@ApiOperation({
		summary: "获取单条预演单详情",
		description: "仅本人 + 当前组织可见，跨组织或他人提案统一 404。",
	})
	@ApiOkResponse({
		description: "获取成功",
		schema: {
			properties: {
				success: { type: "boolean", example: true },
				data: { $ref: "#/components/schemas/ProposalViewDto" },
				message: { type: "string" },
			},
		},
	})
	async getById(
		@CurrentActor() actor: ActorContext,
		@Param("id") id: string,
	) {
		const data = await this.proposalService.getById(actor, id);
		return { success: true, data, message: "预演单详情获取成功" };
	}

	@Post("batch-dismiss")
	@HttpCode(HttpStatus.OK)
	@RequiresPermission("agent.draft")
	@ApiBody({ type: BatchDismissProposalsDto })
	@ApiOperation({
		summary: "批量收起待处理预演单",
		description: "用于攒满 20 张上限时的批量清理，不改任何账本。",
	})
	@ApiOkResponse({
		description: "收起完成",
		schema: {
			properties: {
				success: { type: "boolean", example: true },
				data: { $ref: "#/components/schemas/BatchDismissResultDto" },
				message: { type: "string" },
			},
		},
	})
	async batchDismiss(
		@Req() req: Request,
		@CurrentActor() actor: ActorContext,
		@Body() dto: BatchDismissProposalsDto,
	) {
		const data = await this.proposalService.batchDismiss(
			actor,
			dto.ids,
			extractRequestId(req),
		);
		return { success: true, data, message: "已批量收起选中预演单" };
	}

	@Post(":id/preview")
	@HttpCode(HttpStatus.OK)
	@RequiresPermission("agent.draft")
	@ApiBody({ type: PreviewEditProposalDto })
	@ApiOperation({
		summary: "原位微调只读重算",
		description: "不写数据库、不重调大模型，仅基于最新账本重算排期与影响并返回差异。",
	})
	@ApiBadRequestResponse({ type: ProposalErrorDto })
	@ApiConflictResponse({ type: ProposalErrorDto })
	@ApiOkResponse({
		description: "只读试算成功",
		schema: {
			properties: {
				success: { type: "boolean", example: true },
				data: { $ref: "#/components/schemas/ProposalPreviewEditResultDto" },
				message: { type: "string" },
			},
		},
	})
	async previewEdit(
		@Req() req: Request,
		@CurrentActor() actor: ActorContext,
		@Param("id") id: string,
		@Body() dto: PreviewEditProposalDto,
	) {
		const data = await this.proposalService.previewEdit(
			actor,
			id,
			dto.inputPayload,
			extractRequestId(req),
		);
		return { success: true, data, message: "试算更新完成" };
	}

	@Post(":id/confirm")
	@HttpCode(HttpStatus.OK)
	@RequiresPermission("agent.draft")
	@ApiBody({ type: ConfirmProposalDto })
	@ApiOperation({
		summary: "确认记入账本",
		description:
			"持组织锁检查修订号与时效：输出一致直接同事务写账本并置 CONFIRMED；存在漂移提交 STALE 并返回 409 PROPOSAL_STALE。",
	})
	@ApiBadRequestResponse({ type: ProposalErrorDto })
	@ApiConflictResponse({
		description: "409 PROPOSAL_STALE（携带 diff/refreshedPreview/baseRevisions）或 PROPOSAL_INVALID_TRANSITION",
		type: ProposalStaleErrorDto,
	})
	@ApiOkResponse({
		description: "确认入账成功",
		schema: {
			properties: {
				success: { type: "boolean", example: true },
				data: { $ref: "#/components/schemas/ProposalConfirmResultDto" },
				message: { type: "string" },
			},
		},
	})
	async confirm(
		@Req() req: Request,
		@CurrentActor() actor: ActorContext,
		@Param("id") id: string,
		@Body() dto: ConfirmProposalDto,
	) {
		const data = await this.proposalService.confirm(
			actor,
			id,
			dto,
			extractRequestId(req),
		);
		return { success: true, data, message: "已确认记入账本" };
	}

	@Post(":id/dismiss")
	@HttpCode(HttpStatus.OK)
	@RequiresPermission("agent.draft")
	@ApiOperation({
		summary: "收起单条预演单",
		description: "将 PENDING / STALE 预演单标记为 DISMISSED，不改任何账本。",
	})
	@ApiConflictResponse({ type: ProposalErrorDto })
	@ApiOkResponse({
		description: "收起成功",
		schema: {
			properties: {
				success: { type: "boolean", example: true },
				data: { $ref: "#/components/schemas/ProposalViewDto" },
				message: { type: "string" },
			},
		},
	})
	async dismiss(
		@Req() req: Request,
		@CurrentActor() actor: ActorContext,
		@Param("id") id: string,
	) {
		const data = await this.proposalService.dismiss(
			actor,
			id,
			extractRequestId(req),
		);
		return { success: true, data, message: "预演单已收起" };
	}

	@Post(":id/recompute")
	@HttpCode(HttpStatus.OK)
	@RequiresPermission("agent.draft")
	@ApiOperation({
		summary: "按最新账本重新试算预演单",
		description: "STALE 状态刷新原地快照；EXPIRED / LEGACY 状态基于原参数生成新 PENDING 预演单。",
	})
	@ApiConflictResponse({
		description: "409 PROPOSAL_ACTIVE_LIMIT_EXCEEDED（携带 limit/activeCount）或 PROPOSAL_INVALID_TRANSITION",
		type: ProposalLimitErrorDto,
	})
	@ApiOkResponse({
		description: "重算成功",
		schema: {
			properties: {
				success: { type: "boolean", example: true },
				data: { $ref: "#/components/schemas/RecomputeProposalResultDto" },
				message: { type: "string" },
			},
		},
	})
	async recompute(
		@Req() req: Request,
		@CurrentActor() actor: ActorContext,
		@Param("id") id: string,
	) {
		const data = await this.proposalService.recompute(
			actor,
			id,
			extractRequestId(req),
		);
		return { success: true, data, message: "已按最新账本重新试算" };
	}
}
