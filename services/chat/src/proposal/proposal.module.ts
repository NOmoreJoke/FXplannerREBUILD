import { Module } from "@nestjs/common";
import { AuthorizationModule } from "../authorization/authorization.module";
import { CorrectionModule } from "../correction/correction.module";
import { PlanModule } from "../plan/plan.module";
import { RateModule } from "../rate/rate.module";
import { TransactionModule } from "../transaction/transaction.module";
import { UsageModule } from "../usage/usage.module";
import { ProposalController } from "./proposal.controller";
import { ProposalService } from "./proposal.service";

/**
 * 知禾 Agent 提案生命周期模块（Goal #7 W41 + Goal #8 Stage 2 W45；技术方案 §1/§2）：
 * 负责 AgentProposal 8 态、5 类提案（PLAN_CREATE / PLAN_ADJUST / TX_BUY / USAGE_RECORD /
 * CORRECTION_APPLY）原位微调只读重算、LedgerRevision 比对与单事务确认入账。
 * 在 app.module.ts 唯一注册，供 ai/ 单向消费，不反向依赖 ai/。
 */
@Module({
	imports: [
		AuthorizationModule,
		PlanModule,
		TransactionModule,
		UsageModule,
		CorrectionModule,
		RateModule,
	],
	controllers: [ProposalController],
	providers: [ProposalService],
	exports: [ProposalService],
})
export class ProposalModule {}
