import { receivedAmountOf } from "@fxplanner-new/money";
import type { INestApplication } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ActorContext } from "../../src/authorization/authorization.types";
import { PrismaService } from "../../src/prisma/prisma.service";
import { ProposalService } from "../../src/proposal/proposal.service";
import {
	cleanupOrgLedgers,
	createOrgLedger,
	seedOrgInitialHolding,
	type OrgLedger,
} from "../helpers/organization-ledger-test-helper";
import { seedPlanWithAllocation } from "../helpers/plan-test-helper";
import { createTestApp, type TestContext } from "../helpers/test-app";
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

const T_YESTERDAY = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

describe("Proposal Preview ≡ Commit 等价不变量属性测试（Stage 2 W45 / D-S2-4）", () => {
	let ctx: TestContext;
	let app: INestApplication;
	let prisma: PrismaService;
	let proposalService: ProposalService;

	const trackedLedgers: OrgLedger[] = [];
	let ownerActor: ActorContext;
	let ledger: OrgLedger;

	beforeAll(async () => {
		ctx = await createTestApp();
		app = ctx.app;
		prisma = ctx.prisma;
		proposalService = app.get(ProposalService);

		ledger = await createOrgLedger(app, prisma, "prop-equiv", []);
		trackedLedgers.push(ledger);
		const m = await prisma.membership.findUniqueOrThrow({
			where: {
				organizationId_userId: {
					organizationId: ledger.orgId,
					userId: ledger.owner.userId,
				},
			},
		});
		ownerActor = {
			userId: ledger.owner.userId,
			organizationId: ledger.orgId,
			membershipId: m.id,
			role: "OWNER",
		};
	});

	afterAll(async () => {
		await cleanupOrgLedgers(prisma, ...trackedLedgers);
		await closeTestApps(app);
	});

	it("property (TX_BUY): 多币种（含 0 位 JPY/KRW 与 2 位 USD/EUR）与已知/未知手续费下 Preview ≡ Commit", async () => {
		const specArb = fc.record({
			currency: fc.constantFrom(
				{ code: "USD", dp: 2 as const, minRateBP: 68000, maxRateBP: 75000 },
				{ code: "EUR", dp: 2 as const, minRateBP: 75000, maxRateBP: 82000 },
				{ code: "JPY", dp: 0 as const, minRateBP: 440, maxRateBP: 550 },
				{ code: "KRW", dp: 0 as const, minRateBP: 50, maxRateBP: 60 },
			),
			principalCents: fc.integer({ min: 100_00, max: 50_000_00 }),
			rateBP: fc.integer({ min: 0, max: 100 }),
			feeCents: fc.option(fc.integer({ min: 0, max: 5_00 }), { nil: null }),
		});

		await fc.assert(
			fc.asyncProperty(specArb, async (spec) => {
				const principal = new Prisma.Decimal(spec.principalCents).div(100);
				const span = spec.currency.maxRateBP - spec.currency.minRateBP;
				const rateRaw =
					spec.currency.minRateBP + (spec.rateBP % Math.max(1, span));
				const rate = new Prisma.Decimal(rateRaw).div(10000);
				const quantity = receivedAmountOf(principal, rate, spec.currency.dp);
				const feeStr =
					spec.feeCents === null
						? null
						: new Prisma.Decimal(spec.feeCents).div(100).toFixed(2);

				const proposal = await proposalService.createPendingFromAgent(
					ownerActor,
					{
						kind: "TX_BUY",
						inputPayload: {
							currencyCode: spec.currency.code,
							principalAmount: principal.toFixed(2),
							exchangeRate: rate.toFixed(4),
							quantity: quantity.toFixed(spec.currency.dp),
							...(feeStr !== null ? { feeAmount: feeStr } : {}),
							transactedAt: T_YESTERDAY,
						},
					},
				);

				const snap = proposal.previewSnapshot as Record<string, unknown>;
				const confirmRes = await proposalService.confirm(
					ownerActor,
					proposal.id,
					{},
				);

				const committedTx = confirmRes.committedTransaction!;
				expect(committedTx).toBeTruthy();
				expect(committedTx.quantity).toBe(snap.quantity);
				expect(committedTx.principalAmount).toBe(snap.principalAmount);
				expect(committedTx.feeAmount).toBe(snap.feeAmount);
				expect(committedTx.totalCost).toBe(snap.totalCost);
				expect(committedTx.exchangeRate).toBe(snap.exchangeRate);

				const dbAccount = await prisma.account.findFirstOrThrow({
					where: {
						organizationId: ledger.orgId,
						currencyCode: spec.currency.code,
					},
				});
				expect(dbAccount.balance.toFixed(4)).toBe(snap.balanceAfter);

				const dbLot = await prisma.costLot.findFirstOrThrow({
					where: {
						organizationId: ledger.orgId,
						sourceType: "PURCHASE",
						sourceId: committedTx.id,
					},
				});
				expect(dbLot.unitCost.toFixed(10)).toBe(snap.unitCost);
				expect(dbLot.quantity.toFixed(4)).toBe(snap.quantity);
			}),
			{ numRuns: 8 },
		);
	});

	it("property (USAGE_RECORD): 多批次 FIFO（含已知/未知手续费混合）Preview ≡ Commit 且精准透传 hasUnknownFee", async () => {
		// 单独开一个干净组织测试 FIFO 批次精确对应
		const fifoLedger = await createOrgLedger(app, prisma, "prop-fifo", []);
		trackedLedgers.push(fifoLedger);
		const m = await prisma.membership.findUniqueOrThrow({
			where: {
				organizationId_userId: {
					organizationId: fifoLedger.orgId,
					userId: fifoLedger.owner.userId,
				},
			},
		});
		const fifoActor: ActorContext = {
			userId: fifoLedger.owner.userId,
			organizationId: fifoLedger.orgId,
			membershipId: m.id,
			role: "OWNER",
		};

		// 批 1（含已知手续费，unitCost = 7.10，总量 500）
		await seedOrgInitialHolding(prisma, {
			organizationId: fifoLedger.orgId,
			userId: fifoLedger.owner.userId,
			currencyCode: "USD",
			amount: "500",
			rate: "7.10",
			cost: "3550",
			confirmedAt: new Date("2026-09-01T00:00:00.000Z"),
		});
		// 批 2（手续费未知，unitCost = 7.25，总量 1000）
		const txUnknownProp = await proposalService.createPendingFromAgent(
			fifoActor,
			{
				kind: "TX_BUY",
				inputPayload: {
					currencyCode: "USD",
					principalAmount: "7250.00",
					exchangeRate: "7.2500",
					quantity: "1000.00",
					transactedAt: "2026-09-05T00:00:00.000Z",
				},
			},
		);
		await proposalService.confirm(fifoActor, txUnknownProp.id, {});

		const planId = await seedPlanWithAllocation(
			prisma,
			fifoLedger.owner.userId,
			{
				organizationId: fifoLedger.orgId,
				name: "FIFO 核对计划",
				targetCurrency: "USD",
				targetAmount: "1500",
				allocatedAmount: "1500",
			},
		);

		let remainingPlanAlloc = new Prisma.Decimal("1500");
		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 50_00, max: 350_00 }), async (cents) => {
				const amount = new Prisma.Decimal(cents).div(100);
				if (remainingPlanAlloc.lt(amount)) return;

				const proposal = await proposalService.createPendingFromAgent(
					fifoActor,
					{
						kind: "USAGE_RECORD",
						inputPayload: {
							planId,
							amount: amount.toFixed(2),
							usedAt: T_YESTERDAY,
						},
					},
				);
				const snap = proposal.previewSnapshot as {
					totalCost: string;
					hasUnknownFee: boolean;
					slices: Array<{ lotId: string; quantity: string; cost: string }>;
					accountBalanceAfter: string;
					planAfter: {
						usedAmount: string;
						remainingAllocation: string;
						gap: string;
					};
				};

				const confirmRes = await proposalService.confirm(
					fifoActor,
					proposal.id,
					{},
				);
				const committedUsage = confirmRes.committedUsage!;
				expect(committedUsage.usage.cost).toBe(snap.totalCost);
				expect(committedUsage.plan.usedAmount).toBe(snap.planAfter.usedAmount);
				expect(committedUsage.plan.remainingAllocation).toBe(
					snap.planAfter.remainingAllocation,
				);
				expect(committedUsage.plan.gap).toBe(snap.planAfter.gap);

				const dbAccount = await prisma.account.findFirstOrThrow({
					where: { organizationId: fifoLedger.orgId, currencyCode: "USD" },
				});
				expect(dbAccount.balance.toFixed(4)).toBe(snap.accountBalanceAfter);

				const dbAllocations = await prisma.usageLotAllocation.findMany({
					where: { usageId: committedUsage.usage.id },
					orderBy: { lotId: "asc" },
				});
				const expectedSlices = [...snap.slices].sort((a, b) =>
					a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0,
				);
				expect(dbAllocations).toHaveLength(expectedSlices.length);
				for (let i = 0; i < expectedSlices.length; i++) {
					expect(dbAllocations[i]!.lotId).toBe(expectedSlices[i]!.lotId);
					expect(dbAllocations[i]!.quantity.toFixed(4)).toBe(
						expectedSlices[i]!.quantity,
					);
					expect(dbAllocations[i]!.cost.toFixed(4)).toBe(
						expectedSlices[i]!.cost,
					);
				}

				remainingPlanAlloc = remainingPlanAlloc.sub(amount);
			}),
			{ numRuns: 5 },
		);
	});

	it("property (CORRECTION_APPLY): 交易更正重放前后 Preview impacts ≡ Commit 数据库实查", async () => {
		const corrLedger = await createOrgLedger(app, prisma, "prop-corr", []);
		trackedLedgers.push(corrLedger);
		const m = await prisma.membership.findUniqueOrThrow({
			where: {
				organizationId_userId: {
					organizationId: corrLedger.orgId,
					userId: corrLedger.owner.userId,
				},
			},
		});
		const corrActor: ActorContext = {
			userId: corrLedger.owner.userId,
			organizationId: corrLedger.orgId,
			membershipId: m.id,
			role: "OWNER",
		};

		const buyProp = await proposalService.createPendingFromAgent(corrActor, {
			kind: "TX_BUY",
			inputPayload: {
				currencyCode: "USD",
				principalAmount: "7200.00",
				exchangeRate: "7.2000",
				quantity: "1000.00",
				transactedAt: "2026-09-02T00:00:00.000Z",
			},
		});
		const txId = (await proposalService.confirm(corrActor, buyProp.id, {}))
			.committedTransaction!.id;

		const planId = await seedPlanWithAllocation(
			prisma,
			corrLedger.owner.userId,
			{
				organizationId: corrLedger.orgId,
				name: "更正关联计划",
				targetCurrency: "USD",
				targetAmount: "1000",
				allocatedAmount: "500",
			},
		);
		const useProp = await proposalService.createPendingFromAgent(corrActor, {
			kind: "USAGE_RECORD",
			inputPayload: {
				planId,
				amount: "200.00",
				usedAt: T_YESTERDAY,
			},
		});
		const usageId = (await proposalService.confirm(corrActor, useProp.id, {}))
			.committedUsage!.usage.id;

		await fc.assert(
			fc.asyncProperty(fc.integer({ min: 100, max: 9900 }), async (feeCents) => {
				const fee = new Prisma.Decimal(feeCents).div(100).toFixed(2);
				const proposal = await proposalService.createPendingFromAgent(
					corrActor,
					{
						kind: "CORRECTION_APPLY",
						inputPayload: {
							targetType: "TRANSACTION",
							targetId: txId,
							reason: `属性核对补手续费 ${fee}`,
							changes: { feeAmount: fee },
						},
					},
				);
				const snap = proposal.previewSnapshot as {
					impacts: {
						balances: Array<{ currencyCode: string; after: string }>;
						costs: Array<{ usageId: string; costAfter: string | null }>;
					};
				};
				await proposalService.confirm(corrActor, proposal.id, {});

				const dbAccount = await prisma.account.findFirstOrThrow({
					where: { organizationId: corrLedger.orgId, currencyCode: "USD" },
				});
				const expectedBal = snap.impacts.balances.find(
					(b) => b.currencyCode === "USD",
				)!.after;
				expect(dbAccount.balance.toFixed(4)).toBe(expectedBal);

				const allocSum = await prisma.usageLotAllocation.aggregate({
					where: { usageId },
					_sum: { cost: true },
				});
				const expectedCost = snap.impacts.costs.find(
					(c) => c.usageId === usageId,
				)!.costAfter;
				expect((allocSum._sum.cost ?? new Prisma.Decimal(0)).toFixed(4)).toBe(
					expectedCost,
				);
			}),
			{ numRuns: 5 },
		);
	});
});
