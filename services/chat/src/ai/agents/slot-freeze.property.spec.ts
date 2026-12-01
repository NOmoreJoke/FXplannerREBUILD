import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ProposalViewDto } from "../../proposal/dto/proposal.dto";
import { evaluateDeterministicRuleEngine } from "./deterministic-rule-engine";
import {
	extractSlotsFromProposal,
	renderSlotPlaceholders,
} from "./slot-extractor";
import type { ResolvedSlot } from "./zhihe.state";

/**
 * 属性测试（Goal #7 W42）：
 * 验证 AiMessage.resolvedSlots 一经抽出并随消息冻结落库，无论后续账本/提案如何变更或深拷贝往返，
 * 回放展示值、精确数值与所属修订号始终恒等不变。
 */
describe("ResolvedSlot 冻结快照属性测试", () => {
	const CURRENCIES = ["USD", "JPY", "EUR", "GBP", "HKD", "AUD"] as const;

	it("任意随机提案生成的槽位在 JSON 往返与模板渲染后数值/修订号恒等不变", () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...CURRENCIES),
				fc.integer({ min: 100, max: 9_999_999 }),
				fc.integer({ min: 0, max: 9999 }),
				fc.bigInt({ min: 1n, max: 10_000_000n }),
				fc.integer({ min: 0, max: 365 }),
				(ccy, whole, frac, revision, dayOffset) => {
					const targetStr = `${whole}.${String(frac).padStart(4, "0")}`;
					const allocStr = `${Math.floor(whole / 4)}.0000`;
					const dateIso = new Date(
						Date.UTC(2026, 11, 1 + dayOffset),
					).toISOString();
					const proposalId = `prop_${ccy}_${whole}`;

					const proposal = {
						id: proposalId,
						organizationId: "org_prop_test",
						kind: "PLAN_CREATE",
						status: "PENDING",
						targetCurrency: ccy,
						inputPayload: {
							targetCurrency: ccy,
							targetAmount: targetStr,
							allocatedAmount: allocStr,
							expectUseDate: dateIso.slice(0, 10),
						},
						previewSnapshot: {
							plan: {
								targetCurrency: ccy,
								targetAmount: targetStr,
								allocatedAmount: allocStr,
								gap: targetStr,
								latestPrepDate: dateIso,
							},
							caps: { maxAllocatable: allocStr },
						},
						baseRevisions: { [ccy]: revision.toString() },
						createdAt: "2026-12-01T00:00:00.000Z",
						updatedAt: "2026-12-01T00:00:00.000Z",
					} as unknown as ProposalViewDto;

					const extracted = extractSlotsFromProposal(
						proposal,
						"propose_plan_create",
						"2026-12-01T00:00:00.000Z",
					);
					const frozenSnapshot = JSON.parse(
						JSON.stringify(extracted),
					) as Record<string, ResolvedSlot>;

					// 模拟随后账本提案被外部大幅改写，冻结快照不应受任何引用污染
					(proposal.previewSnapshot.plan as Record<string, unknown>).targetAmount =
						"999999999.0000";
					proposal.baseRevisions[ccy] = "999999999999";

					const targetKey = `prop.${proposalId}.target`;
					const allocKey = `prop.${proposalId}.allocated`;
					const template = `目标 {{${targetKey}}}，拟计入已有 {{${allocKey}}}。`;

					const firstPass = renderSlotPlaceholders(template, frozenSnapshot);
					const secondPass = renderSlotPlaceholders(template, frozenSnapshot);

					expect(firstPass.renderedText).toBe(secondPass.renderedText);
					expect(firstPass.renderedSlots[targetKey]?.value).toBe(targetStr);
					expect(firstPass.renderedSlots[targetKey]?.baseRevision).toBe(
						revision.toString(),
					);

					const checked = evaluateDeterministicRuleEngine({
						text: template,
						slotRegistry: frozenSnapshot,
						userContent: `建一个 ${ccy} 计划`,
						memberCount: 1,
					});
					expect(checked.passed).toBe(true);
					expect(checked.renderedText).toBe(firstPass.renderedText);
				},
			),
			{ numRuns: 50 },
		);
	});
});
