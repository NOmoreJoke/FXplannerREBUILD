import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import {
	ArrayMaxSize,
	ArrayMinSize,
	IsArray,
	IsBoolean,
	IsIn,
	IsInt,
	IsObject,
	IsOptional,
	IsString,
	Max,
	Min,
} from "class-validator";
import { CorrectionApplyResultDto } from "../../correction/dto/correction.dto";
import { PlanDetailDto, PlanDto } from "../../plan/dto/plan.dto";
import { TransactionDto } from "../../transaction/dto/transaction.dto";
import { CreateUsageRespDto } from "../../usage/dto/usage.dto";
import { PROPOSAL_KINDS, PROPOSAL_STATUSES } from "../proposal-rules";

/** 提案模块 DTO（OpenAPI 契约唯一来源；Goal #7 W41） */

export class ProposalPreviewDiffItemDto {
	@ApiProperty({ description: "变更字段路径", type: String })
	field!: string;

	@ApiProperty({ description: "字段展示名", type: String })
	label!: string;

	@ApiProperty({ description: "更新前数值串", type: String })
	before!: string;

	@ApiProperty({ description: "更新后数值串", type: String })
	after!: string;
}

export class ProposalViewDto {
	@ApiProperty({ description: "提案 ID", type: String })
	id!: string;

	@ApiProperty({ description: "所属组织 ID", type: String })
	organizationId!: string;

	@ApiPropertyOptional({ description: "关联 AI 会话 ID", type: String, nullable: true })
	conversationId!: string | null;

	@ApiPropertyOptional({ description: "关联 AI 消息 ID", type: String, nullable: true })
	messageId!: string | null;

	@ApiPropertyOptional({ description: "关联 Agent 运行 ID", type: String, nullable: true })
	agentRunId!: string | null;

	@ApiPropertyOptional({ description: "起草人 User ID（个人注销后置空）", type: String, nullable: true })
	createdById!: string | null;

	@ApiPropertyOptional({ description: "确认人 User ID（个人注销后置空）", type: String, nullable: true })
	confirmedById!: string | null;

	@ApiProperty({ description: "提案类型", enum: [...PROPOSAL_KINDS], type: String })
	kind!: string;

	@ApiProperty({ description: "提案状态（8 态）", enum: [...PROPOSAL_STATUSES], type: String })
	status!: string;

	@ApiPropertyOptional({ description: "作废原因说明", type: String, nullable: true })
	invalidReason!: string | null;

	@ApiPropertyOptional({ description: "幂等替代键", type: String, nullable: true })
	supersedeKey!: string | null;

	@ApiProperty({ description: "提案输入参数载荷（JSON）", type: Object })
	inputPayload!: Record<string, unknown>;

	@ApiProperty({ description: "试算预览快照（JSON）", type: Object })
	previewSnapshot!: Record<string, unknown>;

	@ApiProperty({
		description: "试算基准账本修订号 { [currencyCode]: revisionString }",
		type: "object",
		additionalProperties: { type: "string" },
	})
	baseRevisions!: Record<string, string>;

	@ApiPropertyOptional({ description: "目标记录版本号（预留）", type: Number, nullable: true })
	targetVersion!: number | null;

	@ApiPropertyOptional({ description: "参考报价时间戳（UTC ISO）", type: String, nullable: true })
	quoteAt!: string | null;

	@ApiProperty({ description: "容器过期时间（UTC ISO）", type: String })
	expiresAt!: string;

	@ApiPropertyOptional({ description: "确认落库的目标实体类型", type: String, nullable: true })
	committedTargetType!: string | null;

	@ApiPropertyOptional({ description: "确认落库的目标实体 ID", type: String, nullable: true })
	committedTargetId!: string | null;

	@ApiProperty({ description: "创建时间（UTC ISO）", type: String })
	createdAt!: string;

	@ApiPropertyOptional({ description: "终态完结时间（UTC ISO）", type: String, nullable: true })
	resolvedAt!: string | null;
}

export class ProposalListDto {
	@ApiProperty({ description: "提案列表", type: [ProposalViewDto] })
	items!: ProposalViewDto[];
}

export class ProposalSummaryDto {
	@ApiProperty({ description: "PENDING 状态数", type: Number })
	pendingCount!: number;

	@ApiProperty({ description: "STALE 状态数", type: Number })
	staleCount!: number;

	@ApiProperty({ description: "活跃待处理总数（PENDING + STALE）", type: Number })
	activeCount!: number;

	@ApiProperty({ description: "每成员每组织活跃待处理上限", type: Number })
	activeLimit!: number;
}

export class ListProposalsQueryDto {
	@ApiPropertyOptional({
		description: "按状态过滤",
		enum: [...PROPOSAL_STATUSES],
		type: String,
	})
	@IsOptional()
	@IsIn([...PROPOSAL_STATUSES], { message: "status 取值非法" })
	status?: string;

	@ApiPropertyOptional({ description: "按会话 ID 过滤", type: String })
	@IsOptional()
	@IsString({ message: "conversationId 必须是字符串" })
	conversationId?: string;

	@ApiPropertyOptional({
		description: "返回上限（1~100，默认 50）",
		type: Number,
		default: 50,
	})
	@IsOptional()
	@Transform(({ value }) =>
		value === undefined || value === "" ? undefined : Number(value),
	)
	@IsInt({ message: "limit 必须是整数" })
	@Min(1, { message: "limit 最小为 1" })
	@Max(100, { message: "limit 最大为 100" })
	limit?: number;
}

export class PreviewEditProposalDto {
	@ApiProperty({
		description: "用户原位微调后的部分或完整参数（如 targetAmount / allocatedAmount / expectUseDate / prepLeadDays / pacePreference）",
		type: Object,
	})
	@IsObject({ message: "inputPayload 必须是对象" })
	inputPayload!: Record<string, unknown>;
}

export class ProposalPreviewEditResultDto {
	@ApiProperty({ description: "提案 ID", type: String })
	proposalId!: string;

	@ApiProperty({ description: "提案类型", type: String })
	kind!: string;

	@ApiProperty({ description: "合并规范化后的输入参数", type: Object })
	inputPayload!: Record<string, unknown>;

	@ApiProperty({ description: "只读重算后的新预览快照", type: Object })
	previewSnapshot!: Record<string, unknown>;

	@ApiProperty({
		description: "重算所依据的账本修订号",
		type: "object",
		additionalProperties: { type: "string" },
	})
	baseRevisions!: Record<string, string>;

	@ApiProperty({ description: "输入字段差异", type: Object })
	fieldDiff!: Record<string, { before: unknown; after: unknown }>;

	@ApiProperty({
		description: "相较原提案预览快照的输出差异列表",
		type: [ProposalPreviewDiffItemDto],
	})
	previewDiff!: ProposalPreviewDiffItemDto[];
}

export class ConfirmProposalDto {
	@ApiPropertyOptional({
		description: "用户微调后的参数（若携带则先合并重算并检查差异与约束）",
		type: Object,
	})
	@IsOptional()
	@IsObject({ message: "inputPayload 必须是对象" })
	inputPayload?: Record<string, unknown>;

	@ApiPropertyOptional({
		description: "STALE 状态下前端用户勾选「我已核对最新数字」确认放行标记",
		type: Boolean,
	})
	@IsOptional()
	@IsBoolean({ message: "acknowledgedStale 必须是布尔值" })
	acknowledgedStale?: boolean;

	@ApiPropertyOptional({
		description: "已完成计划重开确认标记（PLAN_ADJUST 触发重开时需确认）",
		type: Boolean,
	})
	@IsOptional()
	@IsBoolean({ message: "acknowledgedReopen 必须是布尔值" })
	acknowledgedReopen?: boolean;
}

export class ProposalConfirmResultDto {
	@ApiProperty({ description: "确认后的提案视图（CONFIRMED）", type: ProposalViewDto })
	proposal!: ProposalViewDto;

	@ApiPropertyOptional({
		description: "PLAN_CREATE 确认落库后的正式计划",
		type: PlanDto,
		nullable: true,
	})
	committedPlan?: PlanDto | null;

	@ApiPropertyOptional({
		description: "PLAN_ADJUST 确认落库后的正式计划详情",
		type: PlanDetailDto,
		nullable: true,
	})
	committedPlanDetail?: PlanDetailDto | null;

	@ApiPropertyOptional({
		description: "TX_BUY 确认落库后的正式买入交易",
		type: TransactionDto,
		nullable: true,
	})
	committedTransaction?: TransactionDto | null;

	@ApiPropertyOptional({
		description: "USAGE_RECORD 确认落库后的使用记录与计划资金面快照",
		type: CreateUsageRespDto,
		nullable: true,
	})
	committedUsage?: CreateUsageRespDto | null;

	@ApiPropertyOptional({
		description: "CORRECTION_APPLY 确认落库后的更正结果",
		type: CorrectionApplyResultDto,
		nullable: true,
	})
	committedCorrection?: CorrectionApplyResultDto | null;

	@ApiProperty({
		description: "账本期间有他处变更但本次结果一致，已静默刷新基准修订号并完成入账",
		type: Boolean,
	})
	revisionRefreshed!: boolean;
}

export class BatchDismissProposalsDto {
	@ApiProperty({
		description: "要收起不记的提案 ID 列表（1~50 条）",
		type: [String],
	})
	@IsArray({ message: "ids 必须是数组" })
	@ArrayMinSize(1, { message: "至少选择 1 条预演单" })
	@ArrayMaxSize(50, { message: "单次最多批量收起 50 条" })
	@IsString({ each: true, message: "ids 元素必须是字符串" })
	ids!: string[];
}

export class BatchDismissResultDto {
	@ApiProperty({ description: "成功收起的提案 ID 列表", type: [String] })
	dismissedIds!: string[];

	@ApiProperty({ description: "实际收起数量", type: Number })
	dismissedCount!: number;

	@ApiProperty({ description: "已不在活跃态或无权跳过的 ID 列表", type: [String] })
	skippedIds!: string[];
}

export class RecomputeProposalResultDto {
	@ApiProperty({ description: "重算生成或刷新的活跃提案视图", type: ProposalViewDto })
	proposal!: ProposalViewDto;

	@ApiPropertyOptional({
		description: "若由 EXPIRED / LEGACY 重开新提案，返回原提案 ID",
		type: String,
		nullable: true,
	})
	replacedProposalId?: string | null;
}

export class ProposalErrorDto {
	@ApiProperty({ description: "错误码", type: String })
	code!: string;

	@ApiProperty({ description: "错误描述", type: String })
	message!: string;
}

export class ProposalStaleDataDto {
	@ApiProperty({
		description: "漂移原因",
		enum: ["LEDGER_DRIFT", "TARGET_CHANGED", "QUOTE_EXPIRED"],
		type: String,
	})
	reason!: string;

	@ApiProperty({
		description: "新旧预览差异列表",
		type: [ProposalPreviewDiffItemDto],
	})
	diff!: ProposalPreviewDiffItemDto[];

	@ApiProperty({
		description: "刷新后的最新试算预览快照",
		type: "object",
		additionalProperties: true,
	})
	refreshedPreview!: Record<string, unknown>;

	@ApiProperty({
		description: "刷新后的账本基准修订号 { [currencyCode]: revisionString }",
		type: "object",
		additionalProperties: { type: "string" },
	})
	baseRevisions!: Record<string, string>;
}

export class ProposalStaleErrorDto extends ProposalErrorDto {
	@ApiPropertyOptional({
		description: "409 PROPOSAL_STALE 漂移详情（PROPOSAL_INVALID_TRANSITION 无此字段）",
		type: ProposalStaleDataDto,
	})
	data?: ProposalStaleDataDto;
}

export class ProposalLimitDataDto {
	@ApiProperty({ description: "活跃预演单上限（默认 20）", type: Number })
	limit!: number;

	@ApiProperty({ description: "当前活跃预演单数量", type: Number })
	activeCount!: number;
}

export class ProposalLimitErrorDto extends ProposalErrorDto {
	@ApiPropertyOptional({
		description:
			"409 PROPOSAL_ACTIVE_LIMIT_EXCEEDED 上限详情（PROPOSAL_INVALID_TRANSITION 无此字段）",
		type: ProposalLimitDataDto,
	})
	data?: ProposalLimitDataDto;
}
