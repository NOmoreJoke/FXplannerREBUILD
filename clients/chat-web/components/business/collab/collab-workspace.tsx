"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Info, X } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { PageLoading } from "@/components/base";
import { ChatInput } from "@/components/business/chat/chat-input";
import { ConversationList } from "@/components/business/chat/conversation-list";
import { MessageList } from "@/components/business/chat/message-list";
import { ApiError } from "@/lib/api/client";
import {
	parseCollabSearchParams,
	type CollabPageContextType,
} from "@/lib/auth/safe-redirect-path";
import { useChat } from "@/lib/hooks/use-chat";
import {
	useConversations,
	useDeleteConversation,
} from "@/lib/hooks/use-conversations";
import { useModels } from "@/lib/hooks/use-models";
import { useOrganizationCapabilities } from "@/lib/hooks/use-organization-capabilities";
import { useCurrentOrganization } from "@/lib/hooks/use-organizations";
import {
	selectActiveProposals,
	useProposalList,
	useProposalSummary,
} from "@/lib/hooks/use-proposals";
import { useChatStore } from "@/lib/stores/chat-store";
import { cn } from "@/lib/utils";
import { ProposalStage } from "./proposal-stage";

const PAGE_CONTEXT_LABELS: Record<CollabPageContextType, string> = {
	home: "工作台账本",
	account: "外汇账户",
	plan: "换汇计划详情",
	report: "成本报告",
};

function isAiServiceUnavailableError(error: unknown): boolean {
	return (
		error instanceof ApiError &&
		error.status === 503 &&
		(error.code === "AI_NOT_CONFIGURED" || error.code === "AI_DISABLED")
	);
}

/**
 * 知禾双栏协作台（Stage 1 · W43）。
 *
 * 兼容并演进原 `ChatWorkspace`：
 * - 完整保留全部既有 `data-testid`（`chat-page` / `chat-current-org` /
 *   `chat-org-tools-status` / `chat-service-unavailable` / `chat-error` / `message-*`）；
 * - 桌面 1440px：左会话侧栏 + 中对话流 + 右备款检视台；
 * - 移动 390px：顶部「对话 | 预演单」分段切换条，杜绝水平溢出；
 * - 解析 `?ctx=&intent=&return=` 轻量入口并携带至当前课题流式请求，支持手动清除锚点。
 */
export function CollabWorkspace() {
	const searchParams = useSearchParams();
	const collabContext = parseCollabSearchParams(searchParams);

	const conversations = useConversations();
	const deleteConversation = useDeleteConversation();
	const chat = useChat();
	const streamingIds = useChatStore((s) => s.streamingIds);
	const selectedProposalId = useChatStore((s) => s.selectedProposalId);
	const setSelectedProposalId = useChatStore((s) => s.setSelectedProposalId);
	const setStreamStageSignal = useChatStore((s) => s.setStreamStageSignal);

	const modelsQuery = useModels();
	const currentOrgQuery = useCurrentOrganization();
	const { can, isLoading: capsLoading } = useOrganizationCapabilities();
	const proposalListQuery = useProposalList({ limit: 50 });
	const proposalSummaryQuery = useProposalSummary();

	const [mobilePane, setMobilePane] = useState<"chat" | "stage">("chat");
	const [contextDismissed, setContextDismissed] = useState(false);
	const [lastSentPromptByConv, setLastSentPromptByConv] = useState<
		Record<string, string>
	>({});
	const promptBucketKey = chat.activeId ?? "__new__";
	const lastSentPrompt = lastSentPromptByConv[promptBucketKey] ?? null;

	const isAiUnavailable = isAiServiceUnavailableError(conversations.error);
	const aiUnavailableCode =
		conversations.error instanceof ApiError
			? conversations.error.code
			: undefined;

	const orgToolsEnabled = modelsQuery.data?.orgToolsEnabled ?? true;
	const currentOrg = currentOrgQuery.data;
	const canDraft = !capsLoading && can("agent.draft");
	const isOnboarded = currentOrg?.onboardingCompleted === true;

	const proposals = useMemo(
		() => proposalListQuery.data?.items ?? [],
		[proposalListQuery.data?.items],
	);
	const activeProposals = selectActiveProposals(proposals);
	const activeLimit = proposalSummaryQuery.data?.activeLimit ?? 20;
	const suppressedDraftMessageIds = useMemo(() => {
		const ids = new Set<string>();
		for (const item of proposals) {
			if (item.status !== "LEGACY" && item.messageId) {
				ids.add(item.messageId);
			}
		}
		return ids;
	}, [proposals]);

	const emptyHint =
		chat.activeId === null && chat.messages.length === 0
			? orgToolsEnabled
				? "向 AI 助手提问公共汇率、当前组织余额与计划缺口，或起草换汇预演单。"
				: "当前仅开放公共汇率与概念问答；组织账本工具未启用。"
			: null;

	const orgStatusBadge = isAiUnavailable
		? aiUnavailableCode === "AI_DISABLED"
			? "AI 功能未开放"
			: "AI 服务待配置"
		: !orgToolsEnabled
			? "账本只读与草稿工具未开放"
			: !isOnboarded
				? "请先完成首次建账以解锁账本问答"
				: canDraft
					? "组织只读与草稿工具已就绪"
					: "组织只读工具已就绪（无草稿保存权限）";

	const useUrlContext = !contextDismissed && collabContext.pageContextType !== null;

	const handleSend = (content: string) => {
		setLastSentPromptByConv((prev) => ({
			...prev,
			[promptBucketKey]: content,
		}));
		void chat.send(
			content,
			useUrlContext
				? {
						pageContextType: collabContext.pageContextType,
						pageContextId: collabContext.pageContextId,
						explicitIntent: collabContext.explicitIntent,
					}
				: undefined,
		);
	};

	const contextLabel =
		useUrlContext && collabContext.pageContextType
			? PAGE_CONTEXT_LABELS[collabContext.pageContextType]
			: null;

	return (
		<div
			data-testid="chat-page"
			className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row"
		>
			<div className="hidden min-h-0 md:flex">
				<ConversationList
					items={conversations.data?.items ?? []}
					activeId={chat.activeId}
					streamingIds={streamingIds}
					loading={conversations.isPending}
					onSelect={(id) => {
						if (id === null) {
							setContextDismissed(true);
						}
						chat.selectConversation(id);
					}}
					onDelete={(id) => {
						deleteConversation.mutate(id, {
							onSuccess: () => {
								if (chat.activeId === id) {
									chat.selectConversation(null);
								}
							},
						});
					}}
					deletePending={deleteConversation.isPending}
				/>
			</div>

			{/* 移动端（< 768px）对话 | 预演单 切换条 */}
			<div
				data-testid="collab-mobile-tabs"
				className="flex shrink-0 items-center justify-between gap-2 border-b border-fact bg-surface-fact px-3 py-2 md:hidden"
			>
				<div className="inline-flex flex-1 rounded-lg border border-fact bg-neutral-note p-0.5 text-xs">
					<button
						type="button"
						data-testid="collab-mobile-tab-chat"
						onClick={() => setMobilePane("chat")}
						className={cn(
							"flex-1 rounded-md px-3 py-1.5 font-medium",
							mobilePane === "chat"
								? "bg-ink-900 text-white"
								: "text-ink-600",
						)}
					>
						对话
					</button>
					<button
						type="button"
						data-testid="collab-mobile-tab-stage"
						onClick={() => setMobilePane("stage")}
						className={cn(
							"flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 font-medium",
							mobilePane === "stage"
								? "bg-ink-900 text-white"
								: "text-ink-600",
						)}
					>
						<span>预演单</span>
						{activeProposals.length > 0 ? (
							<span className="rounded-full bg-brand px-1.5 py-0.5 text-[10px] leading-none text-white tabular-nums">
								{activeProposals.length}
							</span>
						) : null}
					</button>
				</div>
				{collabContext.returnTo ? (
					<Link
						href={collabContext.returnTo}
						className="inline-flex shrink-0 items-center gap-1 text-xs text-ink-600"
					>
						<ArrowLeft className="size-3.5" aria-hidden="true" />
						<span>返回</span>
					</Link>
				) : null}
			</div>

			{/* 中间主对话栏 */}
			<section
				className={cn(
					"min-h-0 min-w-0 flex-1 flex-col",
					mobilePane === "chat" ? "flex" : "hidden md:flex",
				)}
			>
				<header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
					<div className="flex flex-wrap items-center gap-2">
						<h1 className="text-base font-semibold text-foreground">AI 助手</h1>
						{currentOrg && (
							<span
								data-testid="chat-current-org"
								className="rounded-full border border-border bg-muted/60 px-2.5 py-0.5 text-xs text-foreground"
							>
								当前组织：{currentOrg.name}
							</span>
						)}
						<span
							data-testid="chat-org-tools-status"
							className="rounded-full bg-muted px-2.5 py-0.5 text-xs text-muted-foreground"
						>
							{orgStatusBadge}
						</span>
						{contextLabel ? (
							<span
								data-testid="collab-page-context-pill"
								className="inline-flex items-center gap-1 rounded-full border border-fact bg-surface-paper px-2.5 py-0.5 text-xs text-ink-700"
							>
								<span>来自：{contextLabel}</span>
								<button
									type="button"
									aria-label="清除当前页面关联上下文"
									onClick={() => setContextDismissed(true)}
									className="rounded-full p-0.5 text-ink-500 hover:text-ink-900"
								>
									<X className="size-3" aria-hidden="true" />
								</button>
							</span>
						) : null}
					</div>
					{collabContext.returnTo ? (
						<Link
							href={collabContext.returnTo}
							data-testid="collab-return-link"
							className="hidden items-center gap-1 text-xs font-medium text-ink-600 hover:text-ink-900 md:inline-flex"
						>
							<ArrowLeft className="size-3.5" aria-hidden="true" />
							<span>返回原页</span>
						</Link>
					) : null}
				</header>

				{isAiUnavailable ? (
					<div
						data-testid="chat-service-unavailable"
						className="flex flex-1 items-center justify-center p-6"
					>
						<div className="max-w-md rounded-2xl border border-neutral-note bg-neutral-note p-6 text-foreground shadow-xs">
							<div className="flex items-start gap-3">
								<Info
									className="mt-0.5 size-5 shrink-0 text-muted-foreground"
									aria-hidden="true"
								/>
								<div className="space-y-2">
									<h2 className="text-base font-semibold text-foreground">
										{aiUnavailableCode === "AI_DISABLED"
											? "AI 助手功能暂未开放"
											: "当前环境尚未配置 AI 模型服务"}
									</h2>
									<p className="text-sm leading-relaxed text-muted-foreground">
										{conversations.error instanceof ApiError
											? conversations.error.message
											: "AI 模型服务未启用，暂无法发起对话。"}
									</p>
									<p className="text-xs leading-relaxed text-muted-foreground">
										你的外汇账户、换汇计划与账本记录均不受任何影响，可照常在左侧菜单使用全部账本功能；配置服务端模型密钥后刷新即可启用对话。
									</p>
								</div>
							</div>
						</div>
					</div>
				) : chat.isLoadingMessages ? (
					<PageLoading />
				) : (
					<MessageList
						messages={chat.messages}
						streamingText={chat.streamText}
						streamingDraft={chat.streamDraft}
						toolActive={chat.toolActive}
						activeToolName={chat.activeToolName}
						emptyHint={emptyHint}
						suppressedDraftMessageIds={suppressedDraftMessageIds}
						suppressStreamingDraft={chat.streamProposal !== null}
					/>
				)}

				{!isAiUnavailable && chat.error !== null && (
					<div
						data-testid="chat-error"
						role="alert"
						className="mx-4 rounded-lg border border-danger bg-danger px-4 py-2.5 text-sm text-danger"
					>
						{chat.error}
					</div>
				)}

				<ChatInput
					streaming={chat.anyStreaming}
					disabled={isAiUnavailable}
					disabledPlaceholder="AI 模型服务未就绪，暂无法发送消息"
					onSend={handleSend}
					onStop={chat.stop}
				/>
			</section>

			{/* 右侧备款检视台（桌面常驻；移动切换呈现） */}
			<div
				className={cn(
					"min-h-0 md:flex md:w-[390px] md:shrink-0 md:border-l md:border-fact lg:w-[440px]",
					mobilePane === "stage" ? "flex flex-1 flex-col" : "hidden",
				)}
			>
				<div className="min-h-0 flex-1">
					<ProposalStage
						proposals={proposals}
						selectedProposalId={selectedProposalId}
						onSelectProposal={setSelectedProposalId}
						onClearStageSignal={() => {
							if (chat.activeId) {
								setStreamStageSignal(chat.activeId, null);
							}
						}}
						anyStreaming={chat.anyStreaming}
						streamSteps={chat.streamSteps}
						streamProposal={chat.streamProposal}
						streamStageSignal={chat.streamStageSignal}
						streamVerification={chat.streamVerification}
						streamError={chat.error}
						orgToolsEnabled={orgToolsEnabled}
						activeLimit={activeLimit}
						onQuickPrompt={
							isAiUnavailable || chat.anyStreaming ? undefined : handleSend
						}
						onRetryLastError={
							lastSentPrompt && !chat.anyStreaming && !isAiUnavailable
								? () => handleSend(lastSentPrompt)
								: undefined
						}
					/>
				</div>
			</div>
		</div>
	);
}
