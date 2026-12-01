import { randomUUID } from "node:crypto";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ActorContext } from "../../src/authorization/authorization.types";
import { ProposalService } from "../../src/proposal/proposal.service";
import { PrismaService } from "../../src/prisma/prisma.service";
import {
	cleanupOrgLedgers,
	createOrgLedger,
	orgHeaders,
	seedOrgInitialHolding,
	type OrgLedger,
} from "../helpers/organization-ledger-test-helper";
import {
	raceBehindAdvisoryLock,
	runBehindAdvisoryLock,
} from "../helpers/postgres-lock-barrier";
import {
	PLAN_EXPECT_USE_DATE,
	PLAN_START_DATE,
	seedPlanWithAllocation,
} from "../helpers/plan-test-helper";
import {
	cleanupUser,
	createTestApp,
	type TestContext,
	type TestUser,
} from "../helpers/test-app";
import { closeTestApps } from "../helpers/test-http";

vi.mock("@nestjs/throttler", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@nestjs/throttler")>();
	class NoopThrottlerGuard {
		async canActivate() {
			return true;
		}
	}
	return { ...actual, ThrottlerGuard: NoopThrottlerGuard };
});

describe("ProposalModule API (/api/organizations/current/proposals)", () => {
	let ctx: TestContext;
	let app: INestApplication;
	let prisma: PrismaService;
	let proposalService: ProposalService;

	const trackedLedgers: OrgLedger[] = [];
	const trackedUsers: TestUser[] = [];

	let ledgerA: OrgLedger;
	let ledgerB: OrgLedger;
	let operatorA: TestUser;
	let viewerA: TestUser;
	let ownerActorA: ActorContext;
	let operatorActorA: ActorContext;

	async function makeActorContext(
		user: TestUser,
		orgId: string,
	): Promise<ActorContext> {
		const m = await prisma.membership.findUniqueOrThrow({
			where: {
				organizationId_userId: { organizationId: orgId, userId: user.userId },
			},
		});
		return {
			userId: user.userId,
			organizationId: orgId,
			membershipId: m.id,
			role: m.role as ActorContext["role"],
		};
	}

	beforeAll(async () => {
		ctx = await createTestApp();
		app = ctx.app;
		prisma = ctx.prisma;
		proposalService = app.get(ProposalService);

		ledgerA = await createOrgLedger(app, prisma, "proposal-a", [
			"OPERATOR",
			"VIEWER",
		]);
		trackedLedgers.push(ledgerA);
		operatorA = ledgerA.members[0]!;
		viewerA = ledgerA.members[1]!;

		ledgerB = await createOrgLedger(app, prisma, "proposal-b", []);
		trackedLedgers.push(ledgerB);

		// 组织 A 先初始化 USD 与 JPY 余额供试算/微调/漂移测试
		await seedOrgInitialHolding(prisma, {
			organizationId: ledgerA.orgId,
			userId: ledgerA.owner.userId,
			currencyCode: "USD",
			amount: "5000",
			rate: "7.10",
			cost: "35500",
			confirmedAt: new Date("2026-09-01T00:00:00.000Z"),
		});
		await seedOrgInitialHolding(prisma, {
			organizationId: ledgerA.orgId,
			userId: ledgerA.owner.userId,
			currencyCode: "JPY",
			amount: "500000",
			rate: "0.048",
			cost: "24000",
			confirmedAt: new Date("2026-09-01T00:00:00.000Z"),
		});

		ownerActorA = await makeActorContext(ledgerA.owner, ledgerA.orgId);
		operatorActorA = await makeActorContext(operatorA, ledgerA.orgId);
	});

	afterAll(async () => {
		await cleanupOrgLedgers(prisma, ...trackedLedgers);
		for (const u of trackedUsers) {
			await cleanupUser(prisma, u.userId);
		}
		await closeTestApps(app);
	});

	it("PLAN_CREATE 全链路：创建 PENDING → summary/list/detail → preview 原位微调无副作用 → confirm 单事务入账+双审计", async () => {
		const agentRunId = `run_${randomUUID().slice(0, 12)}`;
		const created = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_CREATE",
				agentRunId,
				inputPayload: {
					name: "美国游学",
					targetCurrency: "USD",
					targetAmount: "10000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "2000",
				},
			},
		);

		expect(created.status).toBe("PENDING");
		expect(created.baseRevisions["USD"]).toBeDefined();
		expect(created.previewSnapshot.targetAmount).toBe("10000.0000");

		// summary & list
		const summaryRes = await request(app.getHttpServer())
			.get("/api/organizations/current/proposals/summary")
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(summaryRes.body.data.pendingCount).toBe(1);
		expect(summaryRes.body.data.activeLimit).toBe(20);

		const listRes = await request(app.getHttpServer())
			.get("/api/organizations/current/proposals")
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(listRes.body.data.items.some((i: { id: string }) => i.id === created.id)).toBe(true);

		// 原位微调（只读预览，不改 DB）
		const planCountBefore = await prisma.plan.count({
			where: { organizationId: ledgerA.orgId },
		});
		const previewRes = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${created.id}/preview`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				inputPayload: {
					targetAmount: "12000",
					allocatedAmount: "3000",
				},
			})
			.expect(200);
		expect(previewRes.body.data.previewSnapshot.targetAmount).toBe("12000.0000");
		expect(previewRes.body.data.previewSnapshot.allocatedAmount).toBe("3000.0000");
		expect(Object.keys(previewRes.body.data.fieldDiff)).toEqual(
			expect.arrayContaining(["targetAmount", "allocatedAmount"]),
		);
		expect(previewRes.body.data.previewDiff.length).toBeGreaterThan(0);

		const planCountAfterPreview = await prisma.plan.count({
			where: { organizationId: ledgerA.orgId },
		});
		expect(planCountAfterPreview).toBe(planCountBefore);

		// 携带微调参数确认入账
		const confirmRes = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${created.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				inputPayload: {
					targetAmount: "12000",
					allocatedAmount: "3000",
				},
			})
			.expect(200);

		expect(confirmRes.body.data.proposal.status).toBe("CONFIRMED");
		expect(confirmRes.body.data.proposal.confirmedById).toBe(ledgerA.owner.userId);
		expect(confirmRes.body.data.committedPlan.targetAmount).toBe("12000.0000");
		expect(confirmRes.body.data.committedPlan.allocatedAmount).toBe("3000.0000");
		const committedPlanId = confirmRes.body.data.committedPlan.id as string;

		// 双审计校验（proposal.confirm + plan.create 均带 agentRunId & USER）
		const audits = await prisma.auditLog.findMany({
			where: {
				organizationId: ledgerA.orgId,
				agentRunId,
				result: "SUCCESS",
			},
			orderBy: { action: "asc" },
		});
		expect(audits.map((a) => a.action)).toEqual(["plan.create", "proposal.confirm"]);
		expect(audits.every((a) => a.actorType === "USER")).toBe(true);
		const confirmDetail = audits[1]!.detail as Record<string, unknown>;
		expect(confirmDetail.proposalId).toBe(created.id);
		expect(confirmDetail.committedTargetId).toBe(committedPlanId);
		expect(confirmDetail.userEdited).toBe(true);

		// 幂等防重复确认 → 409 PROPOSAL_INVALID_TRANSITION
		const dupRes = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${created.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(409);
		expect(dupRes.body.code).toBe("PROPOSAL_INVALID_TRANSITION");
	});

	it("账本修订漂移：输出一致无感刷新放行 vs 输出有差异 409 PROPOSAL_STALE 并强制勾选后确认", async () => {
		// 1. 输出一致无感刷新：先创建 JPY 提案（allocatedAmount="0"，余额足够且排期不依赖 allocatableBalance）
		// 随后买入一笔极小 JPY 让 revision +1（但目标金额、allocated="0"、排期、maxAllocatable=targetAmount 均未变）
		const noDiffProposal = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_CREATE",
				inputPayload: {
					name: "零差漂移测试",
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
			},
		);

		// 新建一条 0 分配的 JPY 计划，plans 触发器将 JPY revision +1；因新计划未占用任何余额，本单 caps/排期/输出完全一致
		await request(app.getHttpServer())
			.post("/api/plans")
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				name: "零占额扰动计划",
				targetCurrency: "JPY",
				targetAmount: "50000",
				expectUseDate: PLAN_EXPECT_USE_DATE,
				prepLeadDays: 3,
				pacePreference: "balanced",
				startDate: PLAN_START_DATE,
				allocatedAmount: "0",
			})
			.expect(201);

		const refreshConfirm = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${noDiffProposal.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({});
		expect(refreshConfirm.status, JSON.stringify(refreshConfirm.body)).toBe(200);
		expect(refreshConfirm.body.data.revisionRefreshed).toBe(true);
		expect(refreshConfirm.body.data.proposal.status).toBe("CONFIRMED");

		// 2. 输出有差异：为剩余 USD 创建两个重叠占额的场景，使 maxAllocatable 真实变化 → 触发 STALE
		const usdAccounts = await prisma.account.findUniqueOrThrow({
			where: {
				organizationId_currencyCode: {
					organizationId: ledgerA.orgId,
					currencyCode: "USD",
				},
			},
		});
		const driftedProposal = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_CREATE",
				inputPayload: {
					name: "漂移拦截单",
					targetCurrency: "USD",
					targetAmount: usdAccounts.balance.toFixed(4),
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "1000",
				},
			},
		);

		// 另一笔计划占走 500 USD → USD 触发器递增，且 driftedProposal 的 caps.allocatableBalance 与 maxAllocatable 均缩水
		await request(app.getHttpServer())
			.post("/api/plans")
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				name: "并发抢占计划",
				targetCurrency: "USD",
				targetAmount: "1000",
				expectUseDate: PLAN_EXPECT_USE_DATE,
				prepLeadDays: 3,
				pacePreference: "balanced",
				startDate: PLAN_START_DATE,
				allocatedAmount: "500",
			})
			.expect(201);

		const staleRes = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${driftedProposal.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(409);
		expect(staleRes.body.code).toBe("PROPOSAL_STALE");
		expect(staleRes.body.data.reason).toBe("LEDGER_DRIFT");
		expect(staleRes.body.data.diff.length).toBeGreaterThan(0);

		// 验证 DB 中确实已持久化提交为 STALE（未被事务回滚）
		const persistedStale = await request(app.getHttpServer())
			.get(`/api/organizations/current/proposals/${driftedProposal.id}`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(persistedStale.body.data.status).toBe("STALE");

		// 未勾选 acknowledgedStale 再点确认 → 仍 409 PROPOSAL_STALE
		const unacked = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${driftedProposal.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({ acknowledgedStale: false })
			.expect(409);
		expect(unacked.body.code).toBe("PROPOSAL_STALE");

		// 勾选 acknowledgedStale: true 后确认 → 成功入账
		const ackConfirm = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${driftedProposal.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({ acknowledgedStale: true })
			.expect(200);
		expect(ackConfirm.body.data.proposal.status).toBe("CONFIRMED");
	});

	it("PLAN_ADJUST 与目标计划取消自动作废（INVALIDATED）", async () => {
		const planRes = await request(app.getHttpServer())
			.post("/api/plans")
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				name: "待调整计划",
				targetCurrency: "JPY",
				targetAmount: "200000",
				expectUseDate: PLAN_EXPECT_USE_DATE,
				prepLeadDays: 3,
				pacePreference: "balanced",
				startDate: PLAN_START_DATE,
				allocatedAmount: "0",
			})
			.expect(201);
		const planId = planRes.body.data.id as string;

		const adjProposal = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_ADJUST",
				inputPayload: {
					planId,
					newTargetAmount: "250000",
				},
			},
		);
		expect(adjProposal.kind).toBe("PLAN_ADJUST");

		// 成功确认调整
		const confirmedAdj = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${adjProposal.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(200);
		expect(confirmedAdj.body.data.committedPlanDetail.targetAmount).toBe("250000.0000");

		// 再起草一条针对该计划的调整提案，随后人为取消计划 → confirm 落 INVALIDATED 并返回 409
		const adjProposal2 = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_ADJUST",
				inputPayload: {
					planId,
					newTargetAmount: "300000",
				},
			},
		);
		await request(app.getHttpServer())
			.post(`/api/plans/${planId}/cancel`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);

		const invRes = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${adjProposal2.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(409);
		expect(invRes.body.code).toBe("PROPOSAL_INVALID_TRANSITION");

		const detailAfterInv = await request(app.getHttpServer())
			.get(`/api/organizations/current/proposals/${adjProposal2.id}`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(detailAfterInv.body.data.status).toBe("INVALIDATED");
		expect(detailAfterInv.body.data.invalidReason).toContain("原计划");
	});

	it("20 条活跃上限拦截、同 supersedeKey 原位替代、batch-dismiss 腾位、EXPIRED/LEGACY 重算", async () => {
		// 先清理 ownerA 的活跃提案确保从 0 计数
		const existing = await prisma.agentProposal.findMany({
			where: {
				organizationId: ledgerA.orgId,
				createdById: ledgerA.owner.userId,
				status: { in: ["PENDING", "STALE"] },
			},
			select: { id: true },
		});
		if (existing.length > 0) {
			await request(app.getHttpServer())
				.post("/api/organizations/current/proposals/batch-dismiss")
				.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
				.send({ ids: existing.map((e) => e.id) })
				.expect(200);
		}

		// 先创建 22 条真实会话用于不同 supersedeKey 限额测试
		const convIds: string[] = [];
		for (let i = 0; i <= 21; i++) {
			const c = await prisma.aiConversation.create({
				data: {
					userId: ledgerA.owner.userId,
					organizationId: ledgerA.orgId,
					title: `limit-conv-${i}`,
				},
			});
			convIds.push(c.id);
		}

		// 用 20 个不同 conversationId 建满 20 张活跃单
		const createdIds: string[] = [];
		for (let i = 0; i < 20; i++) {
			const p = await proposalService.createPendingFromAgent(ownerActorA, {
				kind: "PLAN_CREATE",
				conversationId: convIds[i]!,
				inputPayload: {
					name: `限额测试-${i}`,
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
			});
			createdIds.push(p.id);
		}

		// 第 21 个新 supersedeKey → 409 PROPOSAL_ACTIVE_LIMIT_EXCEEDED 且不静默删旧单
		await expect(
			proposalService.createPendingFromAgent(ownerActorA, {
				kind: "PLAN_CREATE",
				conversationId: convIds[20]!,
				inputPayload: {
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
			}),
		).rejects.toMatchObject({
			response: { code: "PROPOSAL_ACTIVE_LIMIT_EXCEEDED" },
		});

		// 同 supersedeKey 连续追问（convIds[0]）允许替换旧稿 → 旧稿 SUPERSEDED、总数保持 20
		const replaced = await proposalService.createPendingFromAgent(ownerActorA, {
			kind: "PLAN_CREATE",
			conversationId: convIds[0]!,
			inputPayload: {
				targetCurrency: "JPY",
				targetAmount: "150000",
				expectUseDate: PLAN_EXPECT_USE_DATE,
				prepLeadDays: 3,
				pacePreference: "balanced",
				startDate: PLAN_START_DATE,
				allocatedAmount: "0",
			},
		});
		const oldRow = await prisma.agentProposal.findUniqueOrThrow({
			where: { id: createdIds[0]! },
		});
		expect(oldRow.status).toBe("SUPERSEDED");
		expect(replaced.status).toBe("PENDING");

		// 批量收起 2 张后腾出空位
		const batchRes = await request(app.getHttpServer())
			.post("/api/organizations/current/proposals/batch-dismiss")
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({ ids: [createdIds[1]!, createdIds[2]!, "non-existent-id"] })
			.expect(200);
		expect(batchRes.body.data.dismissedCount).toBe(2);
		expect(batchRes.body.data.skippedIds).toEqual(["non-existent-id"]);

		// 模拟 EXPIRED & recompute
		const toExpire = await proposalService.createPendingFromAgent(ownerActorA, {
			kind: "PLAN_CREATE",
			inputPayload: {
				targetCurrency: "JPY",
				targetAmount: "100000",
				expectUseDate: PLAN_EXPECT_USE_DATE,
				prepLeadDays: 3,
				pacePreference: "balanced",
				startDate: PLAN_START_DATE,
				allocatedAmount: "0",
			},
		});
		await prisma.agentProposal.updateMany({
			where: { id: toExpire.id, organizationId: ledgerA.orgId },
			data: { expiresAt: new Date(Date.now() - 1000) },
		});

		// 过期单 confirm → 惰性收敛 EXPIRED 并返回 409
		await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${toExpire.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(409);

		// 过期单 recompute → 基于原参数创建全新 PENDING 提案
		const recomputeRes = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${toExpire.id}/recompute`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(recomputeRes.body.data.replacedProposalId).toBe(toExpire.id);
		expect(recomputeRes.body.data.proposal.status).toBe("PENDING");

		// LEGACY 不可直接 confirm，可 recompute 升级成新 PENDING
		const legacy = await prisma.agentProposal.create({
			data: {
				organizationId: ledgerA.orgId,
				createdById: ledgerA.owner.userId,
				kind: "PLAN_CREATE",
				status: "LEGACY",
				inputPayload: {
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
				previewSnapshot: {},
				baseRevisions: {},
				expiresAt: new Date(Date.now() + 3600_000),
			},
		});
		await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${legacy.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(409);
		const legacyRecompute = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${legacy.id}/recompute`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(legacyRecompute.body.data.replacedProposalId).toBe(legacy.id);
		expect(legacyRecompute.body.data.proposal.status).toBe("PENDING");
	});

	it("安全隔离：本人起草本人可见（同组织他人/跨组织 404）、VIEWER 403、锁等期间降权即时 403+DENIED 审计", async () => {
		const opProposal = await proposalService.createPendingFromAgent(
			operatorActorA,
			{
				kind: "PLAN_CREATE",
				inputPayload: {
					name: "Operator 专属单",
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
			},
		);

		// 同组织 Owner 也不能越权查看/确认 Operator 个人预演单（PRD §3.2）
		await request(app.getHttpServer())
			.get(`/api/organizations/current/proposals/${opProposal.id}`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(404);
		await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${opProposal.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(404);

		// 跨组织（orgB 头访问 orgA 提案）→ 404
		await request(app.getHttpServer())
			.get(`/api/organizations/current/proposals/${opProposal.id}`)
			.set(orgHeaders(ledgerB.owner, ledgerB.orgId))
			.expect(404);

		// VIEWER 调用写端点 → 403 PERMISSION_DENIED
		const viewerDeny = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${opProposal.id}/confirm`)
			.set(orgHeaders(viewerA, ledgerA.orgId))
			.send({})
			.expect(403);
		expect(viewerDeny.body.code).toBe("PERMISSION_DENIED");

		// 锁等期间成员被降权为 VIEWER（旧 JWT 复用）→ 锁内重读最新角色 403 + DENIED 审计
		const requestId = `demote-confirm-${randomUUID()}`;
		const res = await runBehindAdvisoryLock(
			prisma,
			`membership:${ledgerA.orgId}`,
			() =>
				request(app.getHttpServer())
					.post(`/api/organizations/current/proposals/${opProposal.id}/confirm`)
					.set(orgHeaders(operatorA, ledgerA.orgId, requestId))
					.send({}),
			async () => {
				await prisma.membership.update({
					where: { id: operatorActorA.membershipId },
					data: { role: "VIEWER" },
				});
			},
		);
		expect(res.status).toBe(403);
		expect(res.body.code).toBe("PERMISSION_DENIED");

		const deniedAudit = await prisma.auditLog.findFirst({
			where: {
				organizationId: ledgerA.orgId,
				actorUserId: operatorA.userId,
				requestId,
				result: "DENIED",
			},
		});
		expect(deniedAudit).not.toBeNull();
	});

	it("对抗性补强（I-1/I-4/I-5/N-1/N-2）：recompute 刷新更新时间戳、重开人类门控、并发双确认与 20 上限重算阻断", async () => {
		// 先清理 ownerA 的活跃单
		const active = await prisma.agentProposal.findMany({
			where: {
				organizationId: ledgerA.orgId,
				createdById: ledgerA.owner.userId,
				status: { in: ["PENDING", "STALE"] },
			},
			select: { id: true },
		});
		if (active.length > 0) {
			await request(app.getHttpServer())
				.post("/api/organizations/current/proposals/batch-dismiss")
				.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
				.send({ ids: active.map((a) => a.id) })
				.expect(200);
		}

		// I-1 回归：PLAN_ADJUST PENDING → 外部调整计划导致 TARGET_CHANGED → recompute 必须刷新 expectedUpdatedAt → 随后 confirm 200
		const planForRecompute = await request(app.getHttpServer())
			.post("/api/plans")
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				name: "I-1 回归计划",
				targetCurrency: "JPY",
				targetAmount: "100000",
				expectUseDate: PLAN_EXPECT_USE_DATE,
				prepLeadDays: 3,
				pacePreference: "balanced",
				startDate: PLAN_START_DATE,
				allocatedAmount: "0",
			})
			.expect(201);
		const planRecId = planForRecompute.body.data.id as string;
		const recDetail = await request(app.getHttpServer())
			.get(`/api/plans/${planRecId}`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);

		const adjRecompProp = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_ADJUST",
				inputPayload: {
					planId: planRecId,
					newTargetAmount: "150000",
					// I-4：即便 Agent 试图伪造旧 expectedUpdatedAt，也应被服务端以真实 plan.updatedAt 覆盖
					expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
				},
			},
		);
		expect(adjRecompProp.inputPayload.expectedUpdatedAt).not.toBe(
			"2020-01-01T00:00:00.000Z",
		);

		// 外部改写同一计划
		await request(app.getHttpServer())
			.patch(`/api/plans/${planRecId}`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				expectedUpdatedAt: recDetail.body.data.updatedAt,
				newTargetAmount: "120000",
			})
			.expect(200);

		// 此时 confirm → STALE (TARGET_CHANGED)
		const staleTarget = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${adjRecompProp.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(409);
		expect(staleTarget.body.code).toBe("PROPOSAL_STALE");
		expect(staleTarget.body.data.reason).toBe("TARGET_CHANGED");

		// STALE → recompute 原地刷新，且刷新 expectedUpdatedAt；紧接 confirm 直接 200（不得再次误判 TARGET_CHANGED）
		const recomputed = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${adjRecompProp.id}/recompute`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(recomputed.body.data.proposal.status).toBe("PENDING");

		const confirmAfterRecomp = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${adjRecompProp.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(200);
		expect(confirmAfterRecomp.body.data.proposal.status).toBe("CONFIRMED");
		expect(confirmAfterRecomp.body.data.committedPlanDetail.targetAmount).toBe(
			"150000.0000",
		);

		// I-4 + I-5 + N-2：已完成计划重新开启门槛与组合参数拒绝
		const completedPlanId = await seedPlanWithAllocation(
			prisma,
			ledgerA.owner.userId,
			{
				organizationId: ledgerA.orgId,
				name: "已严格完成计划",
				targetCurrency: "JPY",
				targetAmount: "50000",
				allocatedAmount: "50000",
				usedAmount: "50000",
			},
		);
		await prisma.plan.updateMany({
			where: { id: completedPlanId, organizationId: ledgerA.orgId },
			data: { status: "COMPLETED" },
		});

		// N-2：重开时携带 newAllocAmount/pacePreference/prepLeadDays 直接 400 拒绝（不产出无法确认的预演单）
		await expect(
			proposalService.createPendingFromAgent(ownerActorA, {
				kind: "PLAN_ADJUST",
				inputPayload: {
					planId: completedPlanId,
					newTargetAmount: "80000",
					pacePreference: "aggressive",
				},
			}),
		).rejects.toMatchObject({
			response: { code: "PROPOSAL_INVALID_PARAMS" },
		});

		// I-4：即便入参夹带 confirmReopen: true，服务端剥离；未传人类 acknowledgedReopen 时 confirm 仍 400
		const reopenProp = await proposalService.createPendingFromAgent(ownerActorA, {
			kind: "PLAN_ADJUST",
			inputPayload: {
				planId: completedPlanId,
				newTargetAmount: "80000",
				confirmReopen: true,
			},
		});
		expect(reopenProp.inputPayload.confirmReopen).toBeUndefined();

		await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${reopenProp.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(400);

		const reopenConfirmed = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${reopenProp.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({ acknowledgedReopen: true })
			.expect(200);
		expect(reopenConfirmed.body.data.committedPlanDetail.status).toBe("ACTIVE");
		expect(reopenConfirmed.body.data.committedPlanDetail.targetAmount).toBe(
			"80000.0000",
		);

		// 并发双确认：同一提案通过屏障同时确认，1 个 200 CONFIRMED，另一个 409 PROPOSAL_INVALID_TRANSITION
		const raceProp = await proposalService.createPendingFromAgent(ownerActorA, {
			kind: "PLAN_CREATE",
			inputPayload: {
				name: "并发双确认测试",
				targetCurrency: "JPY",
				targetAmount: "100000",
				expectUseDate: PLAN_EXPECT_USE_DATE,
				prepLeadDays: 3,
				pacePreference: "balanced",
				startDate: PLAN_START_DATE,
				allocatedAmount: "0",
			},
		});
		const raceResults = await raceBehindAdvisoryLock(
			prisma,
			`membership:${ledgerA.orgId}`,
			[
				() =>
					request(app.getHttpServer())
						.post(`/api/organizations/current/proposals/${raceProp.id}/confirm`)
						.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
						.send({}),
				() =>
					request(app.getHttpServer())
						.post(`/api/organizations/current/proposals/${raceProp.id}/confirm`)
						.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
						.send({}),
			],
		);
		const statuses = raceResults.map((r) => r.status).sort();
		expect(statuses).toEqual([200, 409]);
		const loser = raceResults.find((r) => r.status === 409)!;
		expect(loser.body.code).toBe("PROPOSAL_INVALID_TRANSITION");

		// 单条 POST /:id/dismiss
		const dismissProp = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_CREATE",
				inputPayload: {
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
			},
		);
		const dismissedSingle = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${dismissProp.id}/dismiss`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(dismissedSingle.body.data.status).toBe("DISMISSED");

		// N-1：绑定不属于当前用户/组织的 conversationId → 400 PROPOSAL_INVALID_PARAMS
		const otherConv = await prisma.aiConversation.create({
			data: {
				userId: operatorA.userId,
				organizationId: ledgerA.orgId,
				title: "other-user-conv",
			},
		});
		await expect(
			proposalService.createPendingFromAgent(ownerActorA, {
				kind: "PLAN_CREATE",
				conversationId: otherConv.id,
				inputPayload: {
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
			}),
		).rejects.toMatchObject({
			response: { code: "PROPOSAL_INVALID_PARAMS" },
		});

		// R-1（直接 PENDING → 外部改计划 → 不经 confirm 直接 recompute → confirm 200；验证真回归路径）
		const directPendingPlanRes = await request(app.getHttpServer())
			.post("/api/plans")
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				name: "R-1 直接重算回归计划",
				targetCurrency: "JPY",
				targetAmount: "100000",
				expectUseDate: PLAN_EXPECT_USE_DATE,
				prepLeadDays: 3,
				pacePreference: "balanced",
				startDate: PLAN_START_DATE,
				allocatedAmount: "0",
			})
			.expect(201);
		const directPlanId = directPendingPlanRes.body.data.id as string;
		const directDetailBefore = await request(app.getHttpServer())
			.get(`/api/plans/${directPlanId}`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);

		const directPendingProp = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_ADJUST",
				inputPayload: {
					planId: directPlanId,
					newTargetAmount: "160000",
				},
			},
		);
		const patchedDirectPlan = await request(app.getHttpServer())
			.patch(`/api/plans/${directPlanId}`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				expectedUpdatedAt: directDetailBefore.body.data.updatedAt,
				newTargetAmount: "130000",
			})
			.expect(200);
		const latestDirectUpdatedAt = patchedDirectPlan.body.data.updatedAt as string;

		const directRecompRes = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${directPendingProp.id}/recompute`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(directRecompRes.body.data.proposal.status).toBe("PENDING");
		expect(directRecompRes.body.data.replacedProposalId).toBeNull();
		expect(directRecompRes.body.data.proposal.inputPayload.expectedUpdatedAt).toBe(
			latestDirectUpdatedAt,
		);

		const directConfirmRes = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${directPendingProp.id}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(200);
		expect(directConfirmRes.body.data.committedPlanDetail.targetAmount).toBe(
			"160000.0000",
		);

		// R-1b（EXPIRED PLAN_ADJUST → 外部改计划 → recompute clone → 新单刷新 expectedUpdatedAt → confirm 200）
		const expAdjustProp = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_ADJUST",
				inputPayload: {
					planId: directPlanId,
					newTargetAmount: "180000",
				},
			},
		);
		await prisma.agentProposal.updateMany({
			where: { id: expAdjustProp.id, organizationId: ledgerA.orgId },
			data: { status: "EXPIRED", resolvedAt: new Date() },
		});
		const patchedAfterExpire = await request(app.getHttpServer())
			.patch(`/api/plans/${directPlanId}`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({
				expectedUpdatedAt: directConfirmRes.body.data.committedPlanDetail.updatedAt,
				newTargetAmount: "170000",
			})
			.expect(200);
		const latestExpUpdatedAt = patchedAfterExpire.body.data.updatedAt as string;

		const expRecompClone = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${expAdjustProp.id}/recompute`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);
		expect(expRecompClone.body.data.replacedProposalId).toBe(expAdjustProp.id);
		expect(expRecompClone.body.data.proposal.inputPayload.expectedUpdatedAt).toBe(
			latestExpUpdatedAt,
		);
		const expCloneId = expRecompClone.body.data.proposal.id as string;
		await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${expCloneId}/confirm`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({})
			.expect(200);

		const recomputeAudit = await prisma.auditLog.findFirst({
			where: {
				organizationId: ledgerA.orgId,
				action: "proposal.recompute",
				targetId: expCloneId,
				result: "SUCCESS",
			},
		});
		expect(recomputeAudit).not.toBeNull();

		// 终态拦截（DISMISSED 单调用 /preview → 409）
		await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${dismissProp.id}/preview`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.send({ inputPayload: { targetCurrency: "JPY" } })
			.expect(409);

		// R-1 非法输入参数校验矩阵（createPendingFromAgent 与 /preview 双入口均为 400 PROPOSAL_INVALID_PARAMS）
		const activeForValidation = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_CREATE",
				inputPayload: {
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
			},
		);
		const baseValidCreate = {
			targetCurrency: "JPY",
			targetAmount: "100000",
			expectUseDate: PLAN_EXPECT_USE_DATE,
			prepLeadDays: 3,
			pacePreference: "balanced",
			startDate: PLAN_START_DATE,
			allocatedAmount: "0",
		};
		const invalidCases: Array<{
			payload: Record<string, unknown>;
			expectedCode: "PROPOSAL_INVALID_PARAMS" | "INVALID_PLAN_PARAMS";
		}> = [
			{
				payload: { ...baseValidCreate, allocatedAmount: "-1" },
				expectedCode: "INVALID_PLAN_PARAMS",
			},
			{
				payload: { ...baseValidCreate, prepLeadDays: 999 },
				expectedCode: "INVALID_PLAN_PARAMS",
			},
			{
				payload: { ...baseValidCreate, expectUseDate: "20xx-13-45" },
				expectedCode: "PROPOSAL_INVALID_PARAMS",
			},
			{
				payload: { ...baseValidCreate, pacePreference: "turbo" },
				expectedCode: "INVALID_PLAN_PARAMS",
			},
			{
				payload: { ...baseValidCreate, targetAmount: "not-a-number" },
				expectedCode: "INVALID_PLAN_PARAMS",
			},
		];
		for (const { payload: badPayload, expectedCode } of invalidCases) {
			await expect(
				proposalService.createPendingFromAgent(ownerActorA, {
					kind: "PLAN_CREATE",
					inputPayload: badPayload,
				}),
			).rejects.toMatchObject({
				status: 400,
				response: { code: expectedCode },
			});
			const previewBad = await request(app.getHttpServer())
				.post(`/api/organizations/current/proposals/${activeForValidation.id}/preview`)
				.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
				.send({ inputPayload: badPayload })
				.expect(400);
			expect(previewBad.body.code).toBe(expectedCode);
		}
		await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${activeForValidation.id}/dismiss`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(200);

		const expAtLimit = await proposalService.createPendingFromAgent(
			ownerActorA,
			{
				kind: "PLAN_CREATE",
				inputPayload: {
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
			},
		);
		// 让它过期，再凑满 20 张活跃单
		await prisma.agentProposal.updateMany({
			where: { id: expAtLimit.id, organizationId: ledgerA.orgId },
			data: { status: "EXPIRED", resolvedAt: new Date() },
		});
		for (let i = 0; i < 20; i++) {
			await proposalService.createPendingFromAgent(ownerActorA, {
				kind: "PLAN_CREATE",
				inputPayload: {
					targetCurrency: "JPY",
					targetAmount: "100000",
					expectUseDate: PLAN_EXPECT_USE_DATE,
					prepLeadDays: 3,
					pacePreference: "balanced",
					startDate: PLAN_START_DATE,
					allocatedAmount: "0",
				},
			});
		}
		const expRecompLimit = await request(app.getHttpServer())
			.post(`/api/organizations/current/proposals/${expAtLimit.id}/recompute`)
			.set(orgHeaders(ledgerA.owner, ledgerA.orgId))
			.expect(409);
		expect(expRecompLimit.body.code).toBe("PROPOSAL_ACTIVE_LIMIT_EXCEEDED");
	});
});
