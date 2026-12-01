"use client";

import { Suspense } from "react";
import { PageLoading } from "@/components/base";
import { CollabWorkspace } from "@/components/business/collab";

/**
 * 知禾双模协作工作台入口页（Stage 1 · W43）。
 * 认证守卫在 (protected)/layout.tsx（勿在此重复）。
 * Suspense 包裹以兼容 App Router 静态预渲染下的 `useSearchParams()`。
 */
export default function ChatPage() {
	return (
		<Suspense fallback={<PageLoading />}>
			<CollabWorkspace />
		</Suspense>
	);
}
