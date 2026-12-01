"use client";

import {
	parsePlanAdjustPayload,
	parsePlanCreatePayload,
	type ProposalView,
} from "@/lib/api/proposals";
import { cn } from "@/lib/utils";

interface ProposalQueueBarProps {
	proposals: readonly ProposalView[];
	selectedId: string | null;
	onSelect: (id: string) => void;
}

function formatQueueTitle(proposal: ProposalView): string {
	if (proposal.kind === "PLAN_CREATE") {
		const input = parsePlanCreatePayload(proposal.inputPayload);
		return input.name
			? `${input.targetCurrency} · ${input.name}`
			: `新建 ${input.targetCurrency} 计划`;
	}
	const input = parsePlanAdjustPayload(proposal.inputPayload);
	return `调整计划${input.newTargetAmount ? ` · ${input.newTargetAmount}` : ""}`;
}

/**
 * 预演单队列条（Stage 1 · W43；锁定方案 B1）。
 *
 * 条件渲染铁律：仅当活跃预演单数量 >= 2 时展示；<= 1 时返回 null，保持检视台单据聚焦。
 */
export function ProposalQueueBar({
	proposals,
	selectedId,
	onSelect,
}: ProposalQueueBarProps) {
	if (proposals.length < 2) {
		return null;
	}

	return (
		<div
			data-testid="proposal-queue-bar"
			className="flex items-center gap-1.5 overflow-x-auto border-b border-fact bg-neutral-note px-4 py-2.5"
			role="tablist"
			aria-label="待核对预演单队列"
		>
			{proposals.map((proposal, index) => {
				const selected = proposal.id === selectedId;
				const isStale = proposal.status === "STALE";
				return (
					<button
						key={proposal.id}
						type="button"
						role="tab"
						aria-selected={selected}
						data-testid={`proposal-queue-item-${proposal.id}`}
						onClick={() => onSelect(proposal.id)}
						className={cn(
							"inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
							selected
								? "border-ink-900 bg-ink-900 text-white"
								: "border-fact bg-surface-fact text-ink-600 hover:text-ink-900",
						)}
					>
						<span
							aria-hidden="true"
							className={cn(
								"size-1.5 rounded-full",
								isStale
									? "bg-amber-500"
									: selected
										? "bg-white"
										: "bg-brand",
							)}
						/>
						<span className="max-w-36 truncate">
							#{index + 1} {formatQueueTitle(proposal)}
						</span>
					</button>
				);
			})}
		</div>
	);
}
