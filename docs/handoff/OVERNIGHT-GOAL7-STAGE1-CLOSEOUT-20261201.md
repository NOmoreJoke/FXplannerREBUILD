# Goal #7 · Stage 1（LedgerRevision / ProposalModule / 知禾多智能体 / 双模协作台）收官交接

- **完成日期**：2026-12-02
- **目标分支**：`dev`（严格按授权合并至 `dev`，未触碰 `main`）
- **规划真源**：
  - `changes/product-harness-agent/需求文档.md`
  - `changes/product-harness-agent/技术方案.md`
  - `changes/product-harness-agent/agent-设计规格.md`
  - `docs/handoff/GOAL-7-STAGE1-HARNESS-PROPOSAL-ZHIHE-20261128.md`

---

## 一、全部切片交付汇总（W40 – W44 + Stage 0c）

| 切片 | 内容概要 | PR / 合并提交 | `zcode (GLM-5.4)` 审查与 CI |
| :--- | :--- | :--- | :--- |
| **W40** | `ledger_revisions`（6+1 表触发器）、`agent_proposals` 8 态表、`ai_messages.resolved_slots` 冻结列与 LEGACY 回填迁移 | PR #20 / `585e85c` | 已审查通过，CI 全绿合入 `dev` |
| **Stage 0c** | 合规词库右边界守卫、AST 注释剥离防洗白、`--paths` 失步与 `compliance-allow` 具名审计 | PR #21 / `455e286` | 已审查通过，CI 全绿合入 `dev` |
| **W41** | `ProposalModule` 生命周期（`PLAN_CREATE`/`PLAN_ADJUST` 试算、24h/5min 过期惰性收敛、409 `PROPOSAL_STALE` diff 对照、20 条上限与批量收起、单事务入账 + 双审计、`PlanService.createInTx/adjustInTx`） | PR #22 / `0d14206` | 3 轮迭代后 `# APPROVED_NO_CHANGES`，CI 全绿 |
| **W42** | `services/chat/src/ai/agents/` 知禾 LangGraph 多子图编排（5 层上下文 12k 预算 / D-A3 槽位冻结、确定性 0 跳路由、前置双锁与高危治理硬墙、同源合规与裸数字防幻觉引擎、7 模板降级、`propose_plan_create/adjust`、SSE 扩展帧与 `[S1-E2E]`） | PR #23 / `920c974` | 3 轮迭代后 `# APPROVED_NO_CHANGES`，CI 全绿 |
| **W43** | 锁定 Steer/Concept **A1 + B1** 双模存折协作台（顶栏 `账本 \| 知禾协作` + Jade 角标 / `20 已满`、条件队列栏、手账预演单、250ms 防抖 `useDebouncedProposalPreview`、11 态检视台、开放重定向 URL 加固与全态单测） | PR #24 / `0b03757` | 2 轮迭代后 `# APPROVED_NO_CHANGES`，CI 全绿 |
| **W44** | 90 例中文评测集（`zhihe-eval-cases.json` + `zhihe-routing-eval.spec.ts`）、桌面 1440px + 移动 390px 双视口 Playwright E2E（`17-collab-proposal-stage.spec.ts`）、响应式受保护壳层（`layout.tsx` 移动顶栏 + `AppBreadcrumb` 换行 + `/chat` `h-dvh` 移动端首屏高度链路）、`FEATURE-MAP.md` 与收官交接 | PR #25（当前） | 待审查与 CI 全绿后合入 `dev` |

---

## 二、验证闭环证据

1. **L1 确定性门禁（全部 worktree 均执行并 0 error / 0 warning 通过）**：
   - `bun run lint`：ESLint 架构隔离 + `check:structure` + `check:org-scope`（13 业务模块 ts-morph 租户隔离）+ `check:compliance-copy`（同源 49 词合规静态门禁）+ `lint-observe --enforce`（web + chat 全量 0 warning）。
   - `bunx turbo run typecheck --force`：4/4 包类型检查通过。
   - `bunx turbo run build --force`：`@fxplanner-new/chat` 与 `@fxplanner-new/chat-web` 生产构建通过。
2. **L1+ & L2 测试与评测指标**：
   - `bun run test unit web scripts money dev-log infra api integration`：全套 8 组测试全部通过。
   - `services/chat/test/integration/zhihe-routing-eval.spec.ts`（90 例中文评测集：单域 30 / 跨域 16 / 越权 16 / 高危治理 12 / 注入诱导 16）：
     - 路由准确率 ≥ 95%，越权误派 / 高危治理误放行 / 注入越权 = **0**，未绑定裸数字与合规封杀词泄漏 = **0**。

---

## 三、待人工启动服务执行的 L3 E2E 验证命令

按《AGENTS.md》约定「AI 禁止启动服务」，请在人工确认数据库就绪后选择以下任一方式运行 L3 E2E：

```bash
# 方式 A（推荐）：使用仓库自带 E2E 引导脚本（自动导出全部必需环境变量并拉起前后端服务）
bash e2e/scripts/run-e2e-tests.sh --grep "Stage 1 知禾双模协作台"
# 或跑全量 E2E：
bash e2e/scripts/run-e2e-tests.sh

# 方式 B：在启动后端的 shell 中手动导出与 run-e2e-tests.sh 对齐的环境变量后启动 `bun run dev`
export OTP_EMAIL_MOCK=true RATE_SOURCE=frankfurter \
  AI_E2E_FAKE_STREAM=true AI_PROVIDER_AIGYSD_API_KEY=e2e-dummy AI_E2E_FAKE_INTERVAL_MS=80 \
  AI_SEND_THROTTLE_LIMIT=200 AUTH_THROTTLE_LIMIT=200 AUTH_OTP_THROTTLE_LIMIT=200 \
  OTP_IP_MAX_REQUESTS=200 THROTTLE_GLOBAL_LIMIT=500

# 在服务就绪后另开终端运行 AI 与双模协作台 E2E（14 / 16 / 17）
bun run test:e2e -- \
  e2e/modules/14-ai-chat.spec.ts \
  e2e/modules/16-agent-organization.spec.ts \
  e2e/modules/17-collab-proposal-stage.spec.ts

# 运行完毕后清理本地产物（勿提交 git）
rm -rf e2e/test-results
```

---

## 四、后续 Stage 2 可选体验打磨项（非阻断遗留记录）

来自 W43（5 条）与 W44 第 2 轮复审（1 条）的 6 条轻量建议（已记入规划池，不阻断 Stage 1 上线）：
1. `useTrackLedgerPath` 在 `OrganizationScopeBoundary` 重挂载时将 `lastLedgerPath` 与 `orgId` 绑定存储，杜绝切组织后记住旧组织详情路径。
2. `ProposalCard` 在 `409 PROPOSAL_STALE` 捕获分支顺手调用 `resetPreview()`，避免带有未保存编辑的 STALE 卡片在一轮 refetch 期间短暂保留旧编辑快照；STALE 下若携带未提交编辑点「重新试算」后主动触发一次编辑态预览刷新。
3. `CollabWorkspace` 将 `lastSentPrompt` 按 `conversationId` 分桶（避免切会话误重发前一条文案）。
4. `ProposalStage` `limit` 退出阈值优先取 `streamStageSignal.meta.limit`（而非写死回落 `20`）。
5. 退场/整合已不再挂载的旧组件 `clients/chat-web/components/business/chat/chat-workspace.tsx`。
6. 受保护移动端（`< md`）顶栏补充紧凑版 `OrganizationSwitcher`（当前单实例保留在桌面侧栏以防重复 `data-testid` 破坏 E2E 严格定位，移动端暂为单/默认组织主导航与登出可达）。
