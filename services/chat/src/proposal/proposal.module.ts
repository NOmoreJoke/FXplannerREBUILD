import { Module } from "@nestjs/common";
import { AuthorizationModule } from "../authorization/authorization.module";
import { PlanModule } from "../plan/plan.module";
import { ProposalController } from "./proposal.controller";
import { ProposalService } from "./proposal.service";

/**
 * 知禾 Agent 提案生命周期模块（Goal #7 W41；技术方案 §1/§2）：
 * 负责 AgentProposal 8 态、原位微调只读重算、LedgerRevision 比对与单事务确认入账。
 * 在 app.module.ts 唯一注册，供 ai/ 单向消费，不反向依赖 ai/。
 */
@Module({
	imports: [AuthorizationModule, PlanModule],
	controllers: [ProposalController],
	providers: [ProposalService],
	exports: [ProposalService],
})
export class ProposalModule {}
