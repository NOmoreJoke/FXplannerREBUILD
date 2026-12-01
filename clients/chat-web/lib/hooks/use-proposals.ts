"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	proposalsApi,
	type ProposalStatus,
	type ProposalView,
} from "@/lib/api/proposals";
import {
	invalidateAfterProposalCommit,
	invalidateProposalQueries,
	queryKeys,
	withOrgScope,
} from "@/lib/api/query-keys";
import { useActiveOrgId } from "@/lib/hooks/use-active-org";
import {
	useLedgerQueryGate,
	useOrganizationCapabilities,
} from "@/lib/hooks/use-organization-capabilities";

/**
 * 知禾预演单查询与变更 hooks（Stage 1 · W43）。
 *
 * 严格遵循组织作用域铁律：
 * - 所有查询键经过 `withOrgScope(orgId, ...)` 分桶；
 * - 门控叠加 `orgId !== null && gate === "ready" && can("agent.use")`；
 * - 确认入账成功后调用 `invalidateAfterProposalCommit` 联动刷新计划/账户/首页/提醒。
 */

export function useProposalSummary() {
	const orgId = useActiveOrgId();
	const gate = useLedgerQueryGate();
	const { can } = useOrganizationCapabilities();
	const canUseAgent = can("agent.use");

	return useQuery({
		queryKey: withOrgScope(orgId, queryKeys.proposals.summary()),
		queryFn: () => proposalsApi.summary(),
		enabled: orgId !== null && gate === "ready" && canUseAgent,
		staleTime: 30_000,
		retry: false,
	});
}

export function useProposalList(filters?: {
	status?: ProposalStatus;
	conversationId?: string;
	limit?: number;
}) {
	const orgId = useActiveOrgId();
	const gate = useLedgerQueryGate();
	const { can } = useOrganizationCapabilities();
	const canUseAgent = can("agent.use");

	return useQuery({
		queryKey: withOrgScope(orgId, queryKeys.proposals.list(filters)),
		queryFn: () => proposalsApi.list(filters),
		enabled: orgId !== null && gate === "ready" && canUseAgent,
		retry: false,
	});
}

export function useProposalDetail(proposalId: string | null) {
	const orgId = useActiveOrgId();
	const gate = useLedgerQueryGate();
	const { can } = useOrganizationCapabilities();
	const canUseAgent = can("agent.use");

	return useQuery({
		queryKey: withOrgScope(
			orgId,
			queryKeys.proposals.detail(proposalId ?? "none"),
		),
		queryFn: () => proposalsApi.getById(proposalId as string),
		enabled:
			orgId !== null &&
			gate === "ready" &&
			canUseAgent &&
			typeof proposalId === "string" &&
			proposalId.length > 0,
		retry: false,
	});
}

export function useConfirmProposal() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (vars: {
			proposalId: string;
			inputPayload?: Record<string, unknown>;
			acknowledgedStale?: boolean;
			acknowledgedReopen?: boolean;
		}) =>
			proposalsApi.confirm(vars.proposalId, {
				...(vars.inputPayload !== undefined
					? { inputPayload: vars.inputPayload }
					: {}),
				...(vars.acknowledgedStale !== undefined
					? { acknowledgedStale: vars.acknowledgedStale }
					: {}),
				...(vars.acknowledgedReopen !== undefined
					? { acknowledgedReopen: vars.acknowledgedReopen }
					: {}),
			}),
		onSuccess: (result) => {
			const planId =
				result.committedPlan?.id ??
				result.committedPlanDetail?.id ??
				result.proposal.committedTargetId ??
				undefined;
			invalidateAfterProposalCommit(queryClient, { planId });
		},
		onError: () => {
			// 409 PROPOSAL_STALE / INVALID_TRANSITION 可能已惰性收敛状态，刷新列表与汇总
			invalidateProposalQueries(queryClient);
		},
	});
}

export function useDismissProposal() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (proposalId: string) => proposalsApi.dismiss(proposalId),
		onSuccess: () => {
			invalidateProposalQueries(queryClient);
		},
	});
}

export function useBatchDismissProposals() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (ids: string[]) => proposalsApi.batchDismiss(ids),
		onSuccess: () => {
			invalidateProposalQueries(queryClient);
		},
	});
}

export function useRecomputeProposal() {
	const queryClient = useQueryClient();

	return useMutation({
		mutationFn: (proposalId: string) => proposalsApi.recompute(proposalId),
		onSuccess: () => {
			invalidateProposalQueries(queryClient);
		},
	});
}

/** 从列表筛选出活跃态预演单（PENDING + STALE），保持后端返回顺序 */
export function selectActiveProposals(
	items: readonly ProposalView[] | undefined,
): ProposalView[] {
	if (!items) return [];
	return items.filter(
		(item) => item.status === "PENDING" || item.status === "STALE",
	);
}
