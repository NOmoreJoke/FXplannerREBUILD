import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	ACTIVE_PROPOSAL_STATUSES,
	PROPOSAL_KINDS,
	PROPOSAL_STATUSES,
	TERMINAL_PROPOSAL_STATUSES,
	areRevisionsEqual,
	buildSupersedeKey,
	computeFieldDiff,
	computePreviewDiff,
	evaluateProposalExpiry,
	isActiveProposalStatus,
	isImplementedProposalKind,
	isProposalKind,
	isStage1ProposalKind,
	isTerminalProposalStatus,
	normalizeRevisionsMap,
	requiredPermissionForKind,
} from "./proposal-rules";

describe("proposal-rules", () => {
	it("8 态划分完备且互斥", () => {
		expect(PROPOSAL_STATUSES).toHaveLength(8);
		expect(
			ACTIVE_PROPOSAL_STATUSES.length + TERMINAL_PROPOSAL_STATUSES.length,
		).toBe(PROPOSAL_STATUSES.length);
		for (const status of ACTIVE_PROPOSAL_STATUSES) {
			expect(isActiveProposalStatus(status)).toBe(true);
			expect(isTerminalProposalStatus(status)).toBe(false);
		}
		for (const status of TERMINAL_PROPOSAL_STATUSES) {
			expect(isActiveProposalStatus(status)).toBe(false);
			expect(isTerminalProposalStatus(status)).toBe(true);
		}
		expect(isActiveProposalStatus("UNKNOWN")).toBe(false);
		expect(isTerminalProposalStatus("UNKNOWN")).toBe(false);
	});

	it("类型识别与权限映射准确", () => {
		for (const kind of PROPOSAL_KINDS) {
			expect(isProposalKind(kind)).toBe(true);
			expect(isImplementedProposalKind(kind)).toBe(true);
		}
		expect(isProposalKind("OTHER")).toBe(false);
		expect(isImplementedProposalKind("OTHER")).toBe(false);
		expect(isStage1ProposalKind("PLAN_CREATE")).toBe(true);
		expect(isStage1ProposalKind("PLAN_ADJUST")).toBe(true);
		expect(isStage1ProposalKind("TX_BUY")).toBe(false);

		expect(requiredPermissionForKind("PLAN_CREATE")).toBe("plan.create");
		expect(requiredPermissionForKind("PLAN_ADJUST")).toBe("plan.adjust");
		expect(requiredPermissionForKind("TX_BUY")).toBe("transaction.create");
		expect(requiredPermissionForKind("USAGE_RECORD")).toBe("usage.create");
		expect(requiredPermissionForKind("CORRECTION_APPLY")).toBe(
			"correction.apply",
		);
	});

	it("property: buildSupersedeKey 确定性且不同会话/类型/目标无碰撞", () => {
		const nonEmptyId = fc
			.stringMatching(/^[a-zA-Z0-9_-]{3,24}$/)
			.filter((s) => s.length >= 3);
		fc.assert(
			fc.property(
				nonEmptyId,
				nonEmptyId,
				nonEmptyId,
				nonEmptyId,
				(convA, convB, planA, planB) => {
					const k1 = buildSupersedeKey(convA, "PLAN_CREATE");
					const k2 = buildSupersedeKey(convA, "PLAN_CREATE");
					expect(k1).toBe(k2);
					expect(k1).not.toBe(
						buildSupersedeKey(convA, "PLAN_ADJUST", planA),
					);
					if (convA !== convB) {
						expect(buildSupersedeKey(convA, "PLAN_CREATE")).not.toBe(
							buildSupersedeKey(convB, "PLAN_CREATE"),
						);
					}
					if (planA !== planB) {
						expect(
							buildSupersedeKey(convA, "PLAN_ADJUST", planA),
						).not.toBe(
							buildSupersedeKey(convA, "PLAN_ADJUST", planB),
						);
					}
				},
			),
			{ numRuns: 100 },
		);
		expect(buildSupersedeKey(null, "PLAN_CREATE")).toBeNull();
		expect(buildSupersedeKey("   ", "PLAN_ADJUST", "p1")).toBeNull();
		// W45 P1-4：TX_BUY 须带逐笔区分量才生成 supersedeKey；不传则返回 null 以免同会话多笔买入互相静默作废
		expect(buildSupersedeKey("conv-1", "TX_BUY")).toBeNull();
		expect(buildSupersedeKey("conv-1", "TX_BUY", "USD:100.00:710.00")).toBe(
			"conv:conv-1:TX_BUY:USD:100.00:710.00",
		);
		expect(buildSupersedeKey("conv-1", "TX_BUY", "USD:100.00:710.00")).not.toBe(
			buildSupersedeKey("conv-1", "TX_BUY", "EUR:50.00:400.00"),
		);
	});

	it("evaluateProposalExpiry 严格边界：expiresAt 与 quoteTtlMs", () => {
		const base = new Date("2026-12-01T00:00:00.000Z");
		const expiresAt = new Date("2026-12-02T00:00:00.000Z");
		const quoteAt = new Date("2026-12-01T00:00:00.000Z");
		const quoteTtlMs = 5 * 60 * 1000;

		expect(
			evaluateProposalExpiry(
				{ status: "PENDING", expiresAt, quoteAt: null },
				new Date(expiresAt.getTime() - 1),
				quoteTtlMs,
			),
		).toEqual({ containerExpired: false, quoteExpired: false, isExpired: false });

		expect(
			evaluateProposalExpiry(
				{ status: "PENDING", expiresAt, quoteAt: null },
				expiresAt,
				quoteTtlMs,
			),
		).toEqual({ containerExpired: true, quoteExpired: false, isExpired: true });

		expect(
			evaluateProposalExpiry(
				{ status: "STALE", expiresAt, quoteAt },
				new Date(base.getTime() + quoteTtlMs - 1),
				quoteTtlMs,
			),
		).toEqual({ containerExpired: false, quoteExpired: false, isExpired: false });

		expect(
			evaluateProposalExpiry(
				{ status: "STALE", expiresAt, quoteAt },
				new Date(base.getTime() + quoteTtlMs),
				quoteTtlMs,
			),
		).toEqual({ containerExpired: false, quoteExpired: true, isExpired: true });

		// 终态不再判定为过期
		expect(
			evaluateProposalExpiry(
				{ status: "CONFIRMED", expiresAt, quoteAt },
				new Date(expiresAt.getTime() + 100000),
				quoteTtlMs,
			),
		).toEqual({ containerExpired: false, quoteExpired: false, isExpired: false });
	});

	it("property: areRevisionsEqual 满足自反、对称与缺失补零一致性", () => {
		const revMapArb = fc.dictionary(
			fc.constantFrom("USD", "JPY", "EUR", "GBP"),
			fc.nat({ max: 1000 }).map((n) => String(n)),
		);
		fc.assert(
			fc.property(revMapArb, revMapArb, (a, b) => {
				expect(areRevisionsEqual(a, a)).toBe(true);
				expect(areRevisionsEqual(a, b)).toBe(areRevisionsEqual(b, a));
			}),
			{ numRuns: 100 },
		);
		expect(areRevisionsEqual({ USD: "0" }, {})).toBe(true);
		expect(areRevisionsEqual({ USD: "1" }, { USD: "0" })).toBe(false);
		expect(normalizeRevisionsMap({ usd: 3, invalid: {} })).toEqual({
			USD: "3",
		});
	});

	it("computeFieldDiff 与 computePreviewDiff 准确识别规范化等价与输出差异", () => {
		const sameDiff = computeFieldDiff(
			{
				targetCurrency: "JPY",
				targetAmount: "1000000.0000",
				expectUseDate: "2030-05-01T00:00:00.000Z",
			},
			{
				targetCurrency: "JPY",
				targetAmount: "1000000",
				expectUseDate: "2030-05-01",
			},
		);
		expect(sameDiff).toEqual({});

		const changedDiff = computeFieldDiff(
			{ targetAmount: "1000000.0000", prepLeadDays: 3 },
			{ targetAmount: "1200000", prepLeadDays: 5 },
		);
		expect(Object.keys(changedDiff)).toEqual(["targetAmount", "prepLeadDays"]);

		const noPreviewDiff = computePreviewDiff(
			{
				kind: "PLAN_CREATE",
				targetAmount: "10000.0000",
				allocatedAmount: "2000.0000",
				latestPrepDate: "2030-04-28T00:00:00.000Z",
				caps: { allocatableBalance: "5000.0000", maxAllocatable: "5000.0000" },
				installments: [
					{ seq: 1, amount: "8000.0000", scheduledAt: "2030-04-28T00:00:00.000Z" },
				],
			},
			{
				kind: "PLAN_CREATE",
				targetAmount: "10000.0000",
				allocatedAmount: "2000.0000",
				latestPrepDate: "2030-04-28T00:00:00.000Z",
				caps: { allocatableBalance: "5000.0000", maxAllocatable: "5000.0000" },
				installments: [
					{ seq: 1, scheduledAt: "2030-04-28T00:00:00.000Z", amount: "8000.0000" },
				],
			},
		);
		expect(noPreviewDiff).toEqual([]);

		const driftedPreviewDiff = computePreviewDiff(
			{
				kind: "PLAN_CREATE",
				targetAmount: "10000.0000",
				allocatedAmount: "5000.0000",
				caps: { allocatableBalance: "5000.0000", maxAllocatable: "5000.0000" },
				installments: [{ seq: 1, amount: "5000.0000" }],
			},
			{
				kind: "PLAN_CREATE",
				targetAmount: "10000.0000",
				allocatedAmount: "5000.0000",
				caps: { allocatableBalance: "3000.0000", maxAllocatable: "3000.0000" },
				installments: [{ seq: 1, amount: "5000.0000" }],
			},
		);
		expect(driftedPreviewDiff.map((d) => d.field)).toEqual([
			"caps.allocatableBalance",
			"caps.maxAllocatable",
		]);

		// W45 P2-6：CORRECTION_APPLY 的 impacts.warnings 变化须被 computePreviewDiff 捕获
		const corrWarnDiff = computePreviewDiff(
			{
				kind: "CORRECTION_APPLY",
				targetType: "TRANSACTION",
				targetId: "tx-1",
				diff: [],
				impacts: { balances: [], allocations: [], costs: [], warnings: [] },
				blockers: [],
			},
			{
				kind: "CORRECTION_APPLY",
				targetType: "TRANSACTION",
				targetId: "tx-1",
				diff: [],
				impacts: {
					balances: [],
					allocations: [],
					costs: [],
					warnings: ["存在未知手续费批次，使用成本为最低估计"],
				},
				blockers: [],
			},
		);
		expect(corrWarnDiff.map((d) => d.field)).toEqual(["impacts.warnings"]);
	});

	it("property (N-13): computeFieldDiff 与 computePreviewDiff 满足自反零差与不可变对称不变量", () => {
		const amountArb = fc
			.integer({ min: 100, max: 1_000_000 })
			.map((n) => `${n}.0000`);
		fc.assert(
			fc.property(
				amountArb,
				amountArb,
				fc.integer({ min: 1, max: 30 }),
				fc.constantFrom("conservative", "balanced", "aggressive"),
				(targetAmount, allocatedAmount, prepLeadDays, pacePreference) => {
					const input = {
						targetCurrency: "USD",
						targetAmount,
						allocatedAmount,
						expectUseDate: "2030-05-01T00:00:00.000Z",
						prepLeadDays,
						pacePreference,
					};
					expect(computeFieldDiff(input, input)).toEqual({});

					const snap = {
						kind: "PLAN_CREATE",
						targetAmount,
						allocatedAmount,
						latestPrepDate: "2030-04-28T00:00:00.000Z",
						caps: {
							allocatableBalance: targetAmount,
							maxAllocatable: targetAmount,
						},
						installments: [
							{ seq: 1, scheduledAt: "2030-04-28T00:00:00.000Z", amount: targetAmount },
						],
					};
					expect(computePreviewDiff(snap, snap)).toEqual([]);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("Stage 2 W45：TX_BUY / USAGE_RECORD / CORRECTION_APPLY 的 supersedeKey、fieldDiff 与 previewDiff", () => {
		expect(buildSupersedeKey("c1", "TX_BUY")).toBeNull();
		expect(buildSupersedeKey("c1", "TX_BUY", "USD:100.00:710.00")).toBe(
			"conv:c1:TX_BUY:USD:100.00:710.00",
		);
		expect(buildSupersedeKey("c1", "USAGE_RECORD", "plan-9")).toBe(
			"conv:c1:USAGE_RECORD:plan-9",
		);
		expect(buildSupersedeKey("c1", "CORRECTION_APPLY", "tx-7")).toBe(
			"conv:c1:CORRECTION_APPLY:tx-7",
		);

		// feeAmount "0" 与 null 严格区分；changes 键序不影响等价比较
		expect(
			computeFieldDiff(
				{ feeAmount: null, changes: { a: "1", b: "2" } },
				{ feeAmount: "0", changes: { b: "2", a: "1" } },
			),
		).toEqual({
			feeAmount: { before: null, after: "0" },
		});

		const txDiff = computePreviewDiff(
			{
				kind: "TX_BUY",
				currencyCode: "JPY",
				quantity: "100000.0000",
				principalAmount: "4800.0000",
				feeAmount: null,
				totalCost: null,
				exchangeRate: "0.04800000",
				unitCost: "0.0480000000",
				planId: null,
				balanceBefore: "0.0000",
				balanceAfter: "100000.0000",
			},
			{
				kind: "TX_BUY",
				currencyCode: "JPY",
				quantity: "100000.0000",
				principalAmount: "4800.0000",
				feeAmount: null,
				totalCost: null,
				exchangeRate: "0.04800000",
				unitCost: "0.0480000000",
				planId: null,
				balanceBefore: "50000.0000",
				balanceAfter: "150000.0000",
			},
		);
		expect(txDiff.map((d) => d.field)).toEqual(["balanceBefore", "balanceAfter"]);

		const usageDiff = computePreviewDiff(
			{
				kind: "USAGE_RECORD",
				planId: "p1",
				currencyCode: "USD",
				amount: "100.0000",
				totalCost: "710.0000",
				hasUnknownFee: false,
				accountBalanceBefore: "500.0000",
				accountBalanceAfter: "400.0000",
				planAfter: { remainingAllocation: "200.0000", gap: "0.0000" },
				slices: [{ lotId: "l1", quantity: "100.0000", cost: "710.0000", feeUnknown: false }],
			},
			{
				kind: "USAGE_RECORD",
				planId: "p1",
				currencyCode: "USD",
				amount: "100.0000",
				totalCost: "725.0000",
				hasUnknownFee: true,
				accountBalanceBefore: "500.0000",
				accountBalanceAfter: "400.0000",
				planAfter: { remainingAllocation: "200.0000", gap: "0.0000" },
				slices: [{ lotId: "l2", quantity: "100.0000", cost: "725.0000", feeUnknown: true }],
			},
		);
		expect(usageDiff.map((d) => d.field)).toEqual([
			"totalCost",
			"hasUnknownFee",
			"slices",
		]);

		const corrDiff = computePreviewDiff(
			{
				kind: "CORRECTION_APPLY",
				targetType: "TRANSACTION",
				targetId: "t1",
				diff: [{ field: "feeAmount", before: null, after: "10.0000" }],
				impacts: { balances: [{ currencyCode: "USD", before: "100.0000", after: "100.0000" }], allocations: [], costs: [] },
				blockers: [],
			},
			{
				kind: "CORRECTION_APPLY",
				targetType: "TRANSACTION",
				targetId: "t1",
				diff: [{ field: "feeAmount", before: null, after: "10.0000" }],
				impacts: { balances: [{ currencyCode: "USD", before: "200.0000", after: "200.0000" }], allocations: [], costs: [] },
				blockers: [],
			},
		);
		expect(corrDiff.map((d) => d.field)).toEqual(["impacts.balances"]);
	});
});
