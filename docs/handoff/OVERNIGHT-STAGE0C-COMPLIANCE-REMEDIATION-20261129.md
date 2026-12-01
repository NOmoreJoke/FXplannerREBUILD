# Stage 0c 合规词库与静态文案门禁审查整改交接报告（`fix/stage0c-compliance-remediation`）

- **分支与隔离 Worktree**：`fix/stage0c-compliance-remediation`（`/Users/kyle/Documents/工作/知爻/Worktrees/stage0c-compliance-remediation`，切自 `origin/dev@c184613`）→ **Draft PR → `dev`**
- **整改对象**：收口 Stage 0c（PR #17）独立审查发现的 `I1`–`I3`（`[Important]`）与 `N1`–`N5`（`[Nit]`），并记账 `N6` 及存量 `P1`–`P3`。

---

## 1. 逐项整改清单

1. **`I1` 白名单边界双侧守卫（`services/chat/src/ai/compliance/compliance-lexicon.ts`）**：
   - 新增右边界守卫 `BOUNDARY_WORD_CHAR_RE = /[\p{Script=Han}\p{L}\p{N}]/u`（以 `codePointAt` + `String.fromCodePoint` 兼容非 BMP 汉字/数字与 emoji）及左跨界封杀词保护 `hasBannedTermCrossingStart`；
   - 彻底拦截 `"不构成投资建议现在换汇"`、`"本工具不构成投资建议买入美元"`、`"不提供投资建议卖出方案"`、`"您已选择时机买入美元"`、`"未选择时机就买入"` 及左跨界拼接 `"确定收益占位区块"` 等 4 条变体，同时保持 `"本工具不构成投资建议"` 零误报。
2. **`I2` AST 具名豁免与披露清单（`scripts/check-compliance-copy.ts`、`plan-cost-summary-card.tsx`）**：
   - 强制行内豁免语法为 `compliance-allow: <封杀词[,封杀词]> | <理由(≥4字符)>`；
   - 逐命中词过滤而非跳过整行（同行 `"稳赚收益"` 仅豁免具名 `收益`，`稳赚`/`赚` 仍拦截；裸标记、模板插值注释、字符串伪造均 0 豁免）；
   - 通过时显式输出具名豁免条数与 `[exempt] file:line [terms] reason` 明细；同步将全仓唯一豁免点 `clients/chat-web/components/business/report/plan-cost-summary-card.tsx:215` 升级为具名形式。
3. **`I3` + `N1` 词库对称收敛（`compliance-lexicon.ts`）**：
   - 删除冗余 `金融投顾`，新增 `投资顾问`、`投顾`、`理财`、`获利`、`跑赢`、`无风险`、`零风险`、`逢低买入`、`逢高卖出`、`换汇好时机`、`建议换汇`、`推荐买入`、`推荐换汇`、`尽快买入`、`尽快换汇`（全仓实测除法定免责 `非投资顾问服务` 外 0 误报）；
   - 将 `COMPLIANCE_ALLOWED_CONTEXTS` 从 21 条收敛至全仓真实非注释源码在用的 9 条，移除 11 条零使用条目（含 `已选择时`/`未选择时`）及过宽子串 `收益区块`/`收益占位`。
4. **`N2` + `N4` + `N5` AST 注释提取、CLI fail-closed 与结构隔离**：
   - `extractCommentSpans` 基于 `ts.createSourceFile`（`.tsx`/`.ts` 区分 `ScriptKind`）提取全部真实注释区间，彻底修复 `if (cond) /\/\//.test(s); const x = "稳赚";` 与 `<p>http://fxplanner.app 稳赚</p>` 两类失步，并去重 `stripCommentsPreservingPositions`；
   - `parseCliArgs` 与 `runCheckComplianceCopy` 对悬空 `--paths`/`--stdin-filename`、缺失目录或 `filesScanned === 0` 全部 fail-closed 返回退出码 `1`；
   - 将 `COMPLIANCE_INLINE_ALLOW_MARKER` 迁出 `compliance-lexicon.ts` 至 `scripts/check-compliance-copy.ts`，从模块结构上杜绝运行时识别注释豁免，并修正时态注释与 `投顾`/`择时` 原因说明。
5. **`N3` 测试矩阵补全（`compliance-lexicon.spec.ts`、`check-compliance-copy.spec.ts`）**：
   - 覆盖 `I1` 全部跨界用例（右界/左跨界/非 BMP）、`I2` 3 条绕过与同行部分豁免、`I3` 全部新增词、`N1`–`N4`、黄金词表防静默收窄、JSX 文本/属性扫描，以及全仓 388 个真实 `.ts/.tsx` 源码的 AST 剥离不变量差分测试。

---

## 2. 独立复核与实测证据

- **独立只读对抗审查**（`research` subagent）：
  - 初审指出 1 项 `[Important]`（左跨界 `"确定收益占位区块"` 拼接绕过）与 4 项 `[Nit]`；
  - 全部修复后经增量复核确认：**`[Important]` = 0**，无阻断遗留。
- **全套实测结果（最后一次代码修改后执行）**：
  - `bun run lint`：Exit `0`（`check:structure` ✅、`check:org-scope` 69 文件 0 违规 ✅、`check:compliance-copy` **388 文件 0 违规，具名豁免 1 条 `plan-cost-summary-card.tsx:215 [收益]`** ✅、`clients/chat-web` 0 errors/0 warnings across 273 files ✅、`services/chat` 0 errors/0 warnings across 285 files ✅）
  - `bunx turbo run typecheck --force`：Exit `0`（4/4 包 PASS，0 cached）
  - `bun run test scripts web money dev-log`：Exit `0`（`web` 45 files / 464 passed、`money` 4 files / 64 passed、`dev-log` 4 files / 31 passed、`scripts` 6 files / 40 tests passed / 1618+ expects）
  - `bun run --cwd services/chat test src/ai/compliance/compliance-lexicon.spec.ts`：Exit `0`（1 file / 6 passed）
  - `bunx turbo run build --force`：Exit `0`（2/2 包 / 21 路由 PASS，0 cached）
  - CLI `--stdin` & `--paths` 双证：合法免责文本退出 `0`；`I1`（右界与左跨界）、`I2`（无理由/模板插值注释）、`N2`（圆括号后正则与 JSX `http://`）、`--paths non-existent-dir`、悬空 `--paths` 全部退出 `1` 并精确定位违规。

---

## 3. 记账项（不阻断当前 PR，按计划隔离/后置）

- **`N6`**：`scripts/check-compliance-copy.ts` 当前从根脚本直接 `import` `services/chat/src/ai/compliance/compliance-lexicon.ts`；待 Stage 1（`W42`）知禾运行时消费方接入时，可按需评估拆为 `packages/compliance-lexicon/`。
- **`P1`（共享本地库环境串扰边界）**：本地 `fxplanner_new_db_local` 已被尚未合入 `dev` 的 PR #20（`W40`）迁移前滚；本次在整改前已运行 `bun run test unit` 观察到 51/52 文件（758 passed，1 todo）全部通过，仅 `services/chat/src/data-request/data-request.service.spec.ts:1379` 因共享库多出 `agent_proposals.{confirmed_by_id,created_by_id}` 外键报预期 8 vs 实际 10（属未合入 PR #20 导致之环境差，严禁重置或篡改本地库）。
- **`P2` / `P3`**：`.github/workflows/{ci,docker-build}.yml` 对 `main` 的触发策略，及 `scripts/` 纳入根 ESLint / `typecheck` 范围，另行在 CI/工具链切片处理。
