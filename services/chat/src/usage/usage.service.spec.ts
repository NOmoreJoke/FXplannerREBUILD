import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import type { AuditService } from "../audit/audit.service";
import { PermissionDeniedException } from "../authorization/authorization.errors";
import type { ActorContext } from "../authorization/authorization.types";
import type { PrismaService } from "../prisma/prisma.service";
import {
	UsageInsufficientAllocationException,
	UsagePlanInvalidTransitionException,
	UsageService,
} from "./usage.service";

const T_YESTERDAY = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

const FINANCE_ACTOR: ActorContext = {
	userId: "u-fin",
	organizationId: "org-1",
	membershipId: "mem-fin",
	role: "FINANCE",
	authMethod: "USER",
};

function createAuditMock() {
	return {
		recordInTx: vi.fn().mockResolvedValue(undefined),
		recordStandalone: vi.fn().mockResolvedValue(undefined),
	} as unknown as {
		recordInTx: ReturnType<typeof vi.fn>;
		recordStandalone: ReturnType<typeof vi.fn>;
	} & AuditService;
}

function createPrismaMock(overrides: {
	planStatus?: string;
	allocAmount?: string;
	usedAmount?: string;
	accountBalance?: string;
	lots?: Array<{
		id: string;
		sourceId: string;
		sourceType: "INITIAL" | "PURCHASE";
		remainingQty: Prisma.Decimal;
		unitCost: Prisma.Decimal;
		acquiredAt: Date;
		createdAt: Date;
		feeUnknown: boolean;
	}>;
} = {}) {
	const $executeRaw = vi.fn().mockResolvedValue(1);
	const $queryRaw = vi.fn().mockResolvedValue(overrides.lots ?? []);
	const membership = {
		findUnique: vi
			.fn()
			.mockResolvedValue({ organizationId: "org-1", role: "FINANCE", status: "ACTIVE" }),
	};
	const organizationSettings = {
		findUnique: vi.fn().mockResolvedValue({
			organizationId: "org-1",
			baseCurrency: "CNY",
			prepPreference: "balanced",
			reminderEnabled: true,
			ledgerStartedAt: null,
		}),
	};
	const planObj = {
		id: "plan-1",
		organizationId: "org-1",
		name: "美国学费",
		targetCurrency: "USD",
		targetAmount: new Prisma.Decimal("5000"),
		status: overrides.planStatus ?? "ACTIVE",
		expectUseDate: new Date("2028-01-01T00:00:00.000Z"),
		prepLeadDays: 3,
		latestPrepDate: new Date("2027-12-28T00:00:00.000Z"),
		pacePreference: "balanced",
		startDate: null,
		createdAt: new Date(),
		updatedAt: new Date(),
	};
	const allocObj = {
		id: "alloc-1",
		planId: "plan-1",
		amount: new Prisma.Decimal(overrides.allocAmount ?? "1000"),
		usedAmount: new Prisma.Decimal(overrides.usedAmount ?? "0"),
	};
	const plan = {
		findFirst: vi.fn().mockResolvedValue(planObj),
		findUnique: vi.fn().mockResolvedValue(planObj),
	};
	const planAllocation = {
		findUnique: vi.fn().mockResolvedValue(allocObj),
	};
	const account = {
		findFirst: vi.fn().mockResolvedValue({
			id: "acc-1",
			balance: new Prisma.Decimal(overrides.accountBalance ?? "2000"),
		}),
		updateMany: vi.fn().mockResolvedValue({ count: 1 }),
	};
	const usageRecord = {
		create: vi.fn().mockResolvedValue({
			id: "usage-1",
			organizationId: "org-1",
			createdById: "u-fin",
			planId: "plan-1",
			currencyCode: "USD",
			amount: new Prisma.Decimal("300"),
			usedAt: new Date(T_YESTERDAY),
			remark: null,
			version: 1,
			createdAt: new Date(),
			updatedAt: new Date(),
		}),
	};
	const usageLotAllocation = {
		createMany: vi.fn().mockResolvedValue({ count: 1 }),
	};
	const costLot = {
		update: vi.fn().mockResolvedValue({}),
	};

	const prisma = {
		$executeRaw,
		$queryRaw,
		membership,
		organizationSettings,
		plan,
		planAllocation,
		account,
		usageRecord,
		usageLotAllocation,
		costLot,
		$transaction: vi.fn(async (cb: (tx: typeof prisma) => Promise<unknown>) =>
			cb(prisma),
		),
	};
	return prisma;
}

describe("UsageService (preview & createInTx)", () => {
	it("preview 只读试算 FIFO 批次消耗并透传 hasUnknownFee", async () => {
		const prisma = createPrismaMock({
			allocAmount: "1000",
			usedAmount: "100",
			accountBalance: "1500",
			lots: [
				{
					id: "lot-1",
					sourceId: "tx-1",
					sourceType: "PURCHASE",
					remainingQty: new Prisma.Decimal("200"),
					unitCost: new Prisma.Decimal("7.1000000000"),
					acquiredAt: new Date("2026-09-01T00:00:00.000Z"),
					createdAt: new Date("2026-09-01T01:00:00.000Z"),
					feeUnknown: false,
				},
				{
					id: "lot-2",
					sourceId: "tx-2",
					sourceType: "PURCHASE",
					remainingQty: new Prisma.Decimal("500"),
					unitCost: new Prisma.Decimal("7.2000000000"),
					acquiredAt: new Date("2026-09-02T00:00:00.000Z"),
					createdAt: new Date("2026-09-02T01:00:00.000Z"),
					feeUnknown: true,
				},
			],
		});
		const audit = createAuditMock();
		const service = new UsageService(prisma as unknown as PrismaService, audit);

		const res = await service.preview(FINANCE_ACTOR, "plan-1", {
			amount: "300",
			usedAt: T_YESTERDAY,
		});

		expect(res.currencyCode).toBe("USD");
		expect(res.hasUnknownFee).toBe(true);
		expect(res.totalCost).toBe("2140.0000"); // 200*7.1 + 100*7.2
		expect(res.slices).toHaveLength(2);
		expect(res.slices[0]).toMatchObject({
			lotId: "lot-1",
			remainingBefore: "200.0000",
			quantity: "200.0000",
			remainingAfter: "0.0000",
			feeUnknown: false,
		});
		expect(res.slices[1]).toMatchObject({
			lotId: "lot-2",
			remainingBefore: "500.0000",
			quantity: "100.0000",
			remainingAfter: "400.0000",
			feeUnknown: true,
		});
		expect(res.planBefore.remainingAllocation).toBe("900.0000");
		expect(res.planAfter.remainingAllocation).toBe("600.0000");
		expect(res.accountBalanceBefore).toBe("1500.0000");
		expect(res.accountBalanceAfter).toBe("1200.0000");
		expect(prisma.$transaction).not.toHaveBeenCalled();
		expect(prisma.usageRecord.create).not.toHaveBeenCalled();
		expect(audit.recordInTx).not.toHaveBeenCalled();
	});

	it("preview 拦截非 ACTIVE 计划与剩余分配不足", async () => {
		const cancelled = createPrismaMock({ planStatus: "CANCELLED" });
		const serviceCancelled = new UsageService(
			cancelled as unknown as PrismaService,
			createAuditMock(),
		);
		await expect(
			serviceCancelled.preview(FINANCE_ACTOR, "plan-1", {
				amount: "100",
				usedAt: T_YESTERDAY,
			}),
		).rejects.toThrow(UsagePlanInvalidTransitionException);

		const insufficient = createPrismaMock({ allocAmount: "200", usedAmount: "150" });
		const serviceInsufficient = new UsageService(
			insufficient as unknown as PrismaService,
			createAuditMock(),
		);
		await expect(
			serviceInsufficient.preview(FINANCE_ACTOR, "plan-1", {
				amount: "100",
				usedAt: T_YESTERDAY,
			}),
		).rejects.toThrow(UsageInsufficientAllocationException);
	});

	it("createInTx 强校验 verifiedRole 权限并透传 agentRunId 与 auditDetailExtra", async () => {
		const prisma = createPrismaMock({
			lots: [
				{
					id: "lot-1",
					sourceId: "tx-1",
					sourceType: "PURCHASE",
					remainingQty: new Prisma.Decimal("500"),
					unitCost: new Prisma.Decimal("7.1000000000"),
					acquiredAt: new Date("2026-09-01T00:00:00.000Z"),
					createdAt: new Date("2026-09-01T01:00:00.000Z"),
					feeUnknown: false,
				},
			],
		});
		const audit = createAuditMock();
		const service = new UsageService(prisma as unknown as PrismaService, audit);

		await expect(
			service.createInTx(
				prisma as unknown as Prisma.TransactionClient,
				FINANCE_ACTOR,
				"plan-1",
				{ amount: "100", usedAt: T_YESTERDAY },
				{ skipOrgLock: true, verifiedRole: "OPERATOR" },
			),
		).rejects.toThrow(PermissionDeniedException);

		await service.createInTx(
			prisma as unknown as Prisma.TransactionClient,
			FINANCE_ACTOR,
			"plan-1",
			{ amount: "300", usedAt: T_YESTERDAY },
			{
				skipOrgLock: true,
				verifiedRole: "FINANCE",
				agentRunId: "run_use_1",
				auditDetailExtra: { proposalId: "prop-use-1", userEdited: false },
			},
		);
		expect(prisma.membership.findUnique).not.toHaveBeenCalled();
		expect(audit.recordInTx).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				agentRunId: "run_use_1",
				detail: expect.objectContaining({
					proposalId: "prop-use-1",
					userEdited: false,
				}),
			}),
		);
	});
});
