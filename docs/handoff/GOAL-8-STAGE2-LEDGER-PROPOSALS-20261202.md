# Goal #8 — Stage 2 交易/使用/更正三类账本预演闭环、台账深链与高亮（`W45–W48`）

> **接力序列**：`Goal #7 (W40–W44)` → `W44.5 (Stage 1 L3 验收复核与 8 项打磨收口)` → **`Goal #8 (Stage 2 · W45–W48)`** → `Goal #9 (Stage 3 · W49–W51)`  
> **上游真源**：`AGENTS.md`、`docs/VERIFY.md`、`design-harness/README.md`、`changes/product-harness-agent/{需求文档.md,技术方案.md,agent-设计规格.md}`、`docs/handoff/OVERNIGHT-GOAL7-STAGE1-CLOSEOUT-20261201.md`

---

## 1. 前置基线与 Stage 1 验收核查结论

1. **Stage 1 L3 E2E 基线（2026-12-02 13:30 实测）**：
   - `e2e/modules/17-collab-proposal-stage.spec.ts` **4/4 通过**（`expected: 4, skipped: 0, unexpected: 0, flaky: 0`，总耗时 `9.21s`），覆盖桌面 `1440×900`（`/plans` 入口→新建预演单→250ms 防抖微调→确认入账；409 `PROPOSAL_STALE` 对照与勾选解锁；诱导裸数字与高危治理拦截）及移动 `390×844`（「对话 | 预演单」分段切换与零横向溢出）。
   - `dev-server.log` **0 处 5xx / 未捕获异常 / Hydration 报错**。
2. **Stage 1 验收后打磨收口（`W44.5` · 8 项）**：
   - 将原交接 §四 6 项轻量建议（`lastLedgerPath` 绑 `orgId`、`409 STALE` 与重算联动 `resetPreview()`/`triggerRefresh()`、`lastSentPrompt` 按会话分桶、`ProposalStage` 阈值优先取 `meta.limit`、退场 `chat-workspace.tsx`、移动端顶栏紧凑版 `OrganizationSwitcher`）与截图实测发现的 2 项信任感修复（Stage 1 提案消息不再左栏重复挂旧版 `PlanDraftCard`；`ProposalCard` 金额展示按 `@fxplanner-new/money` `roundToCurrency` 格式化去 `.0000` 尾零）合并收口并重新验收。

---

## 2. 已锁定 Stage 2 工程决策（`D-S2-1`–`D-S2-4`）

1. **`D-S2-1` L3 跨会话软偏好记忆（`ai_user_memories`）选定选项 A（暂缓出 Stage 2）**：
   - 本轮 **零数据库迁移**（`AgentProposal.kind` 已预留 `TX_BUY | USAGE_RECORD | CORRECTION_APPLY`，`quoteAt` 与 `targetVersion` 列已于 `W40` 落库）；
   - 将 `ai_user_memories`（白名单 4 类软偏好 + `DataRequest` 个人/组织注销联动 + 设置页「清空知禾记忆」）登记进下文 §5 待办清单。
2. **`D-S2-2` 买入预演单（`TX_BUY`）输入与报价时效边界**：
   - 首期仅支持粘贴/输入文字解析买入要素，**不做**银行回单图片 OCR；
   - 涉及实时参考汇率折算时严格复用 `services/chat/src/rate/rate.constants.ts` `QUOTE_TTL_MS`（5 分钟）判定报价过期，过期后进入 `expired` 态引导重算，**严禁**跳过时效校验直接写账本。
3. **`D-S2-3` 三域服务 `preview` 与 `*InTx` 统一切点**：
   - `TransactionService`：新增零副作用 `preview()`（复用 `transaction-calculator.ts`）与单事务 `createInTx()`；
   - `UsageService`：新增零副作用 `preview()`（复用 `usage-calculator.ts` FIFO 消耗试算，强制透传 `hasUnknownFee`）与单事务 `createInTx()`；
   - `CorrectionService`：复用已有 `preview()`，将私有 `applyInTransaction()` 抽出为受控公开 `applyInTx()`，并把 `CORRECTION_TARGET_CHANGED` 统一映射为 `409 PROPOSAL_STALE { reason: "TARGET_CHANGED", diff }`。
4. **`D-S2-4` 等价不变量红线**：
   - 同快照修订号（`ledger_revisions`）与有效报价下，`Preview` 试算输出（账户余额增量、FIFO 批次消耗与成本、目标计划缺口）与 `Commit` 真实入账后的账本差额必须**严格相等**（零浮点漂移），并由 `fast-check` 属性测试锁定。

---

## 3. 四切片推进计划（`W45`–`W48`）

| 切片 | 分支建议 | 核心交付范围 | 退出门（L1 / L2 / L3） |
| :--- | :--- | :--- | :--- |
| **`W45`** | `feat/stage2-w45-ledger-proposal-backend` | 1. 按 `design-harness` 先做 1 轮 `Steer / Concept`，锁定 `TX_BUY` / `USAGE_RECORD` / `CORRECTION_APPLY` 预演卡布局与台账高亮样式并沉淀至 `design-harness/intelligence/memories/`；<br>2. 落地 `TransactionService.{preview,createInTx}`、`UsageService.{preview,createInTx}`、`CorrectionService.applyInTx`；<br>3. 扩展 `ProposalModule`（`proposal-rules.ts` / `proposal.service.ts` / DTO）支持三类提案生成、微调重算、`QUOTE_TTL_MS` 过期、目标版本漂移 `409 PROPOSAL_STALE` 与单事务入账；<br>4. 补齐 **Preview ≡ Commit `fast-check` 属性测试** 与 `proposal.spec.ts` / `organization-matrix.spec.ts` 扩展。 | L1 全绿 + `generate:api` 双跑 SHA-256 零漂移 + 属性测试与 API 矩阵 0 failed |
| **`W46`** | `feat/stage2-w46-zhihe-ledger-tools` | 1. 在 `services/chat/src/ai/agents/` 注册 `propose_tx_buy`、`propose_usage_record`、`propose_correction_apply`（全走 `tool-guard.ts` + `.strict()` zod + 缺参澄清 + 槽位提取器）；<br>2. 扩展 `PreDispatchPermissionGate`、`IntentRouter`（`tx_buy` / `usage_record` / `correction_apply` 显式意图 0 跳直派）、`DeterministicRuleEngine` 与 `factual-template.ts`；<br>3. 扩展 `E2eFakeAgentChatModel` `[S2-E2E]` 确定性驱动；<br>4. 扩展 `zhihe-eval-cases.json` 中文评测集（覆盖买入/用款/更正单域、跨域、`OPERATOR` 越权登记用款 `GWT-H2` 与诱导）。 | L1 全绿 + 单/集成测 0 failed + 中文评测集路由准确率 ≥ 95%、越权/裸数字/合规漏放 = 0 |
| **`W47`** | `feat/stage2-w47-collab-ledger-cards-ui` | 1. 扩展 `clients/chat-web/components/business/collab/` 的 `ProposalCard` / `ProposalStage`：买入卡（含 5 分钟报价过期与重算引导）、用款卡（FIFO 批次明细与未知手续费最低估计提示）、更正卡（重放前后对照与强确认勾选）；<br>2. 在 `/accounts/[currency]`、`/transactions/new`、`/plans/[id]`、`/corrections/new` 接入「请知禾帮我预演」轻入口；<br>3. 实现确认入账后跳回台账带 `?highlight=<id>` 的单次高亮回执展示。 | L1 全绿 + `web` 组件全态单测（含 Solo-First 与 Team `OPERATOR` 拦截态） |
| **`W48`** | `feat/stage2-w48-stage2-e2e-closeout` | 1. 新增双视口 E2E `e2e/modules/18-collab-ledger-proposals.spec.ts`（桌面 `1440px` + 移动 `390px` 覆盖三类预演→微调→入账→台账 `?highlight=` 高亮、目标漂移 `409 STALE` 与团队 `OPERATOR` 越权拦截）；<br>2. 刷新 `docs/FEATURE-MAP.md`、`AGENTS.md` 与 Stage 2 收官交接报告。 | 全量 L1 / L2 全绿 + 人类启服后 L3 E2E（`14 / 16 / 17 / 18`）全绿 |

---

## 4. 统一工作流纪律

- 每个切片在独立隔离 worktree 执行（禁止直接修改或合并 `dev` / `main`），AI **严禁启动服务**，提交前清理 `e2e/test-results/`；
- 每个切片完成 **L1**（`bun run lint` 0 error / 0 warning、`bunx turbo run typecheck --force`、`bun run test web unit scripts money dev-log`、`bunx turbo run build --force`）+ 对应 **L2**（`api` / `integration` / `infra`）+ 独立只读对抗审查（`[Important] = 0`）后再开 Draft PR → `dev`。

---

## 5. 未决事项与后续待办清单（Pending Backlog）

以下事项暂未纳入 `Goal #8 (Stage 2)`，统一登记跟踪，防止后续遗漏：

1. **L3 跨会话软偏好记忆（`ai_user_memories`）** — *来自 `agent-设计规格.md §4.2`（选项 A 延后）*：
   - 新增 Prisma 表 `ai_user_memories`（複合作用域 `(userId, organizationId)`，非向量黑盒）；
   - 严格限 4 类白名单非敏感键（`frequent_currencies` / `common_purpose_tags` / `default_prep_lead_habit` / `reply_verbosity`），过 `compliance-lexicon` 与黑名单校验；
   - 接入 `DataRequest` 个人注销与组织删除清理链路，并在 `/settings` 增加「清空知禾记忆」按钮。
2. **Goal #9 · Stage 3（`W49–W51`）：账本/报告结构化解读卡与第 2 层语义复核** — *来自 `changes/product-harness-agent/技术方案.md §3.1`*：
   - 解读卡原型定型 → `ReportSnapshotProjector` + `LocalFactualGenerator` → 第 2 层可选 `ComplianceReviewerAgent`（按 `snapshotHash` 缓存）→ `/plans/[id]` 与 `/reports` 同源可打印解读卡 + 对抗集验收。
3. **`Solo-First` 与 R2 旧 E2E 顶栏文案统一** — *来自 Stage 1 实测审计*：
   - 当前 `e2e/modules/16-agent-organization.spec.ts:209` 在单成员组织下硬断言 `chat-org-tools-status` 文本为 `组织只读与草稿工具已就绪`，因此 `memberCount === 1` 下暂保留该兼容标签；
   - 后续重构 `16-agent-organization.spec.ts` 以多人团队（`memberCount > 1`）断言该标签后，同步将 `CollabWorkspace` 单人态标签与引导语彻底去「组织」措辞（落实 `GWT-H1`）。
4. **既定明确后置与上线拍板项** — *来自 `ITERATION-REFACTOR-ROADMAP-20261119.md` & `LAUNCH-CHECKLIST.md`*：
   - 设置内变更本位币与停旧建新状态机（`SM05` / `STOPPED`，当前建账后锁定）；
   - 独立静态 `/terms`、`/privacy` 法务正文页（`WEB-03`，待正式运营主体信息落定）；
   - 域名切流决策、生产 `infra/compose/.env` 密钥配置、免责声明终审与正式部署。
