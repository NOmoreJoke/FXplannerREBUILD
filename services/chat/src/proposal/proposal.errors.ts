import { HttpException, HttpStatus } from "@nestjs/common";
import type {
	ProposalPreviewDiffItem,
	ProposalStaleReason,
} from "./proposal-rules";

/** 提案不存在、非本人起草或不属于当前组织（防枚举，统一 404） */
export class ProposalNotFoundException extends HttpException {
	constructor() {
		super(
			{ code: "PROPOSAL_NOT_FOUND", message: "预演单不存在或已无权查看" },
			HttpStatus.NOT_FOUND,
		);
	}
}

/** 提案参数或微调入参非法（400） */
export class ProposalInvalidParamsException extends HttpException {
	constructor(message: string) {
		super(
			{ code: "PROPOSAL_INVALID_PARAMS", message },
			HttpStatus.BAD_REQUEST,
		);
	}
}

/** 提案状态流转非法（已确认/已收起/已过期/已被替代/已作废/历史只读等不可再流转） */
export class ProposalInvalidTransitionException extends HttpException {
	constructor(message: string, code = "PROPOSAL_INVALID_TRANSITION") {
		super({ code, message }, HttpStatus.CONFLICT);
	}
}

/** 账本修订或目标状态发生漂移（409 PROPOSAL_STALE，附带新旧对照与刷新后的预览快照） */
export class ProposalStaleException extends HttpException {
	constructor(params: {
		reason: ProposalStaleReason;
		message: string;
		diff: ProposalPreviewDiffItem[];
		refreshedPreview: Record<string, unknown>;
		baseRevisions: Record<string, string>;
	}) {
		super(
			{
				code: "PROPOSAL_STALE",
				message: params.message,
				data: {
					reason: params.reason,
					diff: params.diff,
					refreshedPreview: params.refreshedPreview,
					baseRevisions: params.baseRevisions,
				},
			},
			HttpStatus.CONFLICT,
		);
	}
}

/** 待处理（PENDING + STALE）提案达到上限（默认 20 条，严禁静默删旧稿） */
export class ProposalActiveLimitExceededException extends HttpException {
	constructor(limit: number, activeCount: number) {
		super(
			{
				code: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED",
				message: `待确认预演单已达 ${limit} 张上限，请先确认或收起部分预演单后再试算新单（你的账本没有任何变化）`,
				data: { limit, activeCount },
			},
			HttpStatus.CONFLICT,
		);
	}
}

/** 暂未开放该类型的提案确认/试算（非 Stage 1 范围内类型） */
export class ProposalUnsupportedKindException extends HttpException {
	constructor(kind: string) {
		super(
			{
				code: "PROPOSAL_UNSUPPORTED_KIND",
				message: `当前版本暂不支持 ${kind} 类型预演单操作`,
			},
			HttpStatus.BAD_REQUEST,
		);
	}
}
