# Harness Memory · W43 双模存折协作台用户拍板决策（2026-12-01）

## 决策来源
- 用户 Steer/Concept 确认：**A1 + B1**。

## 锁定方案
1. **A1 · 顶栏双模式分栏切换（`账本 | 知禾协作`）**
   - 位置：受保护区顶栏 `<AppBreadcrumb actions={...} />` 右侧、`<ReminderBell />` 左侧。
   - 形态：胶囊双段切换条 `账本` vs `知禾协作`，默认记住最近一次账本路径（内存态 `lastLedgerPath`，安全回跳兜底 `/home`）。
   - 角标：`知禾协作` 右侧挂载后端实时 `/organizations/current/proposals/summary` 计数：
     - 存在活跃预演单且未达上限（`0 < activeCount < activeLimit`）：品牌松翠徽标 `bg-brand text-white` 展示数字；
     - 达到上限（`activeCount >= activeLimit`，默认 `20`）：琥珀警告胶囊 `bg-caution border-caution text-caution` 展示 `20 已满`。

2. **B1 · 右侧预演单队列栏按数量条件渲染**
   - 当当前上下文下活跃预演单（`PENDING` / `STALE`）数量 `<= 1` 时，队列切换栏完全隐藏（`return null`），检视台保持单据聚焦。
   - 当活跃预演单 `>= 2` 时，检视台顶部展开横向可切换队列条，展示每张预演单的币种、动作类型与状态信号（待确认 / 需核对更新）。
   - 满 `20` 条阻断态触发时，检视台切换为批量清理面板（勾选列表 + `批量收起所选`），显式声明「不静默删除任何旧预演单，你的账本没有任何变化」。

3. **Solo-First vs Team-on-Demand 语言分层**
   - 依据 `GET /organizations/current` 的 `memberCount`：
     - `memberCount <= 1`：单人手账存折口吻，不出现组织审批/审计术语，无权限降级卡片仅使用自然说明；
     - `memberCount > 1`：团队协作口吻，说明组织名字与只读权限分工、留存审计记录。

4. **红线约束**
   - 业务代码与页面严禁直写 `jade-*` / `mint-*` / `cream-*` / `lilac-*`；仅使用语义 token。
   - `bg-commit` 仅用于真实写入账本的确认提交按钮；非入账主操作统一 `bg-ink-900 text-white`。
   - 250ms 原位微调防抖与 `AbortController` 严格收敛在 `clients/chat-web/hooks/use-debounced-proposal-preview.ts`，页面与业务组件零 `useEffect`、零命令式定时器。
