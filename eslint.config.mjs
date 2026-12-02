import { createRequire } from 'node:module';

const require = createRequire(new URL('./packages/eslint-config/package.json', import.meta.url));
const nextConfigRequire = createRequire(require.resolve('eslint-config-next/package.json'));
const tsParser = require('@typescript-eslint/parser');
const tsPlugin = require('@typescript-eslint/eslint-plugin');
const reactHooksPlugin = nextConfigRequire('eslint-plugin-react-hooks');

const NODE_IO_BUILTINS = [
  'child_process',
  'cluster',
  'dgram',
  'dns',
  'fs',
  'fs/promises',
  'http',
  'https',
  'net',
  'os',
  'path',
  'process',
  'readline',
  'tls',
  'worker_threads',
];

// 既有存量 useEffect 页面级过渡白名单（禁止继续扩张；业务组件已全数清零，页面级剩余存量逐步收敛）
const LEGACY_USE_EFFECT_FILES = [
  'clients/chat-web/app/(protected)/corrections/new/page.tsx',
  'clients/chat-web/app/(protected)/home/page.tsx',
  'clients/chat-web/app/(protected)/layout.tsx',
  'clients/chat-web/app/(protected)/market/page.tsx',
  'clients/chat-web/app/(protected)/onboarding/page.tsx',
  'clients/chat-web/app/(protected)/plans/new/page.tsx',
  'clients/chat-web/app/(protected)/transactions/new/page.tsx',
  'clients/chat-web/components/business/report/plan-report-print-view.tsx',
];

const NO_RAW_PALETTE_TOKEN_RULE = {
  selector:
    'Literal[value=/\\b(?:mint|cream|jade|lilac)-(?:[0-9]+|subtle|hover|rule)\\b/], TemplateElement[value.raw=/\\b(?:mint|cream|jade|lilac)-(?:[0-9]+|subtle|hover|rule)\\b/]',
  message:
    '[设计底座红线] 禁止在页面与业务组件中直写 mint-* / cream-* / jade-* / lilac-* 原始色阶；请改用 design-harness/foundations/colors.md 定义的语义类（bg-commit / border-l-fact / bg-brand / bg-caution / bg-danger / bg-neutral-note / bg-surface-paper）或中性色 ink-*。',
};

const NO_IMPERATIVE_TIMER_RULE = {
  selector:
    "CallExpression[callee.name=/^(setTimeout|requestAnimationFrame|requestIdleCallback)$/], CallExpression[callee.object.name='window'][callee.property.name=/^(setTimeout|requestAnimationFrame|requestIdleCallback)$/]",
  message:
    '[根因修复] 禁止在页面/业务组件中使用 setTimeout/rAF/rIC 打时序补丁，请修复状态流、事件回调或交由受控 hook 处理。',
};

const NO_RAW_USE_EFFECT_RULE = {
  selector:
    "CallExpression[callee.name='useEffect'], CallExpression[callee.object.name='React'][callee.property.name='useEffect']",
  message:
    '[架构护栏] 新建页面/业务组件禁止裸写 useEffect。请优先使用派生状态、事件处理、React Query/Zustand，或封装到 clients/chat-web/hooks/。',
};

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/.next/**',
      '**/dist/**',
      '**/build/**',
      '**/.turbo/**',
      '**/coverage/**',
      'e2e/test-results/**',
      'clients/chat-web/lib/api/schema.gen.ts',
    ],
  },
  {
    files: [
      'clients/chat-web/**/*.{ts,tsx}',
      'services/chat/src/**/*.ts',
      'packages/money/src/**/*.ts',
      'packages/dev-log-server/src/**/*.ts',
    ],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      'react-hooks': reactHooksPlugin,
    },
    linterOptions: {
      reportUnusedDisableDirectives: 'off',
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-check': false,
          'ts-expect-error': 'allow-with-description',
          minimumDescriptionLength: 10,
        },
      ],
    },
  },
  // 跨端契约隔离：前端禁止直接引入后端源码
  {
    files: ['clients/chat-web/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/services/chat/**'],
              message:
                '[契约红线] 前端禁止直接引入后端源码。共享类型必须经 bun run --cwd clients/chat-web generate:api 从 OpenAPI 生成，纯函数进 @fxplanner-new/money。',
            },
          ],
        },
      ],
    },
  },
  // 前端单向依赖红线：ui 禁止反向依赖 base / business（合并跨端契约禁令）
  {
    files: ['clients/chat-web/components/ui/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/services/chat/**'],
              message:
                '[契约红线] 前端禁止直接引入后端源码。共享类型必须经 bun run --cwd clients/chat-web generate:api 从 OpenAPI 生成，纯函数进 @fxplanner-new/money。',
            },
            {
              group: ['@/components/base/*', '@/components/base', '@/components/business/*', '../base/*', '../business/*'],
              message:
                '[架构红线] 组件依赖必须单向（business → base → ui），ui 原语禁止引入 base 或 business 组件。',
            },
          ],
        },
      ],
    },
  },
  // 前端单向依赖红线：base 禁止反向依赖 business（合并跨端契约禁令）
  {
    files: ['clients/chat-web/components/base/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/services/chat/**'],
              message:
                '[契约红线] 前端禁止直接引入后端源码。共享类型必须经 bun run --cwd clients/chat-web generate:api 从 OpenAPI 生成，纯函数进 @fxplanner-new/money。',
            },
            {
              group: ['@/components/business/*', '../business/*'],
              message:
                '[架构红线] 组件依赖必须单向（business → base → ui），base 组件禁止引入 business 组件。',
            },
          ],
        },
      ],
    },
  },
  // 前端禁止直接写 mint-* / cream-* / jade-* / lilac-* 原始色阶（注意 flat config 同名规则按块整体覆盖，需逐层自包含）
  {
    files: ['clients/chat-web/app/**/*.{ts,tsx}', 'clients/chat-web/components/**/*.{ts,tsx}'],
    ignores: ['clients/chat-web/components/ui/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', NO_RAW_PALETTE_TOKEN_RULE],
    },
  },
  // 前端禁止使用命令式定时器打时序补丁（叠加原始色阶禁令）
  {
    files: ['clients/chat-web/app/**/*.{ts,tsx}', 'clients/chat-web/components/**/*.{ts,tsx}'],
    ignores: [
      'clients/chat-web/components/ui/**/*.{ts,tsx}',
      // 存量过渡：打印弹窗延迟触发 window.print()
      'clients/chat-web/components/business/report/plan-report-print-view.tsx',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        NO_RAW_PALETTE_TOKEN_RULE,
        NO_IMPERATIVE_TIMER_RULE,
      ],
    },
  },
  // 前端新页面与业务组件禁止裸写 useEffect（存量白名单逐步清零；叠加原始色阶与定时器禁令）
  {
    files: ['clients/chat-web/app/**/*.{ts,tsx}', 'clients/chat-web/components/**/*.{ts,tsx}'],
    ignores: [
      'clients/chat-web/components/ui/**/*.{ts,tsx}',
      ...LEGACY_USE_EFFECT_FILES,
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        NO_RAW_PALETTE_TOKEN_RULE,
        NO_IMPERATIVE_TIMER_RULE,
        NO_RAW_USE_EFFECT_RULE,
      ],
    },
  },
  // packages/money 零 IO 纯函数红线
  {
    files: ['packages/money/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: NODE_IO_BUILTINS.map((mod) => ({
            name: mod,
            message: `[纯函数红线] packages/money 严禁引入 IO/环境模块 "${mod}"，该包仅允许零 IO 精度与舍入纯函数。`,
          })),
          patterns: [
            {
              group: ['node:*'],
              message:
                '[纯函数红线] packages/money 严禁引入 node:* IO 模块，该包仅允许零 IO 精度与舍入纯函数。',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message: '[纯函数红线] packages/money 严禁发起网络请求（fetch）。',
        },
      ],
    },
  },
  // ToB R1 后端模块单向依赖红线（技术方案 §4.1，Goal #3A W13）。
  // 注意：flat config 对同一文件的 no-restricted-imports 按块整体替换、不合并，
  // 因此 authorization/audit 的禁令块必须自包含全部禁入组（含 ai），不得依赖前块叠加。
  {
    files: [
      'services/chat/src/organization/**/*.ts',
      'services/chat/src/account/**/*.ts',
      'services/chat/src/plan/**/*.ts',
      'services/chat/src/proposal/**/*.ts',
      'services/chat/src/transaction/**/*.ts',
      'services/chat/src/usage/**/*.ts',
      'services/chat/src/correction/**/*.ts',
      'services/chat/src/reminder/**/*.ts',
      'services/chat/src/report/**/*.ts',
      'services/chat/src/home/**/*.ts',
      'services/chat/src/onboarding/**/*.ts',
      'services/chat/src/settings/**/*.ts',
      'services/chat/src/data-request/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/src/ai', '**/src/ai/**', '**/ai', '**/ai/**'],
              message:
                '[架构红线] 组织/业务模块禁止反向依赖 ai/；ai 只能单向消费业务模块公开 Service（技术方案 §4.1）。',
            },
          ],
        },
      ],
    },
  },
  // Goal #7 W41 架构隔离：ai/ 只消费只读预览与 ProposalService，禁止引入提案/业务控制器绕过 HTTP 守卫，
  // 且禁止在 ai/ 中直接调用业务 Service 写账本方法（create/createInTx/adjust/adjustInTx/complete/cancel）
  {
    files: ['services/chat/src/ai/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/proposal/*.controller',
                '**/proposal/*.controller.*',
                '**/plan/*.controller',
                '**/plan/*.controller.*',
                '**/transaction/*.controller',
                '**/transaction/*.controller.*',
                '**/usage/*.controller',
                '**/usage/*.controller.*',
                '**/correction/*.controller',
                '**/correction/*.controller.*',
              ],
              message:
                '[架构红线] ai/ 禁止直接引入提案或业务控制器（只能通过只读预览与 ProposalService 创建 PENDING 提案）。',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.property.name=/^(create|createInTx|adjust|adjustInTx|apply|applyInTx|complete|cancel)$/][callee.object.property.name=/^(planService|transactionService|usageService|correctionService)$/], CallExpression[callee.property.name=/^(create|createInTx|adjust|adjustInTx|apply|applyInTx|complete|cancel)$/][callee.object.name=/^(planService|transactionService|usageService|correctionService)$/], CallExpression[callee.property.name=/^(confirm|dismiss|batchDismiss|recompute|previewEdit)$/][callee.object.property.name='proposalService'], CallExpression[callee.property.name=/^(confirm|dismiss|batchDismiss|recompute|previewEdit)$/][callee.object.name='proposalService']",
          message:
            '[架构红线] ai/ 禁止绕过人类确认直接调用业务写账本方法或人类审批方法（confirm/dismiss/recompute/previewEdit），必须经 ProposalService 生成待确认提案。',
        },
      ],
    },
  },
  // authorization 仅可依赖 organization 的最小 Membership 读契约与 prisma/auth 类型，
  // 禁止引入业务记账模块与 ai（权限层不得耦合业务实现）
  {
    files: ['services/chat/src/authorization/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/src/ai',
                '**/src/ai/**',
                '**/ai',
                '**/ai/**',
                '**/src/account',
                '**/src/account/**',
                '**/account/**',
                '**/src/plan',
                '**/src/plan/**',
                '**/plan/**',
                '**/src/proposal',
                '**/src/proposal/**',
                '**/proposal/**',
                '**/src/transaction',
                '**/src/transaction/**',
                '**/transaction/**',
                '**/src/usage',
                '**/src/usage/**',
                '**/usage/**',
                '**/src/correction',
                '**/src/correction/**',
                '**/correction/**',
                '**/src/reminder',
                '**/src/reminder/**',
                '**/reminder/**',
                '**/src/report',
                '**/src/report/**',
                '**/report/**',
                '**/src/home',
                '**/src/home/**',
                '**/home/**',
                '**/src/onboarding',
                '**/src/onboarding/**',
                '**/onboarding/**',
                '**/src/settings',
                '**/src/settings/**',
                '**/settings/**',
                '**/src/data-request',
                '**/src/data-request/**',
                '**/data-request/**',
              ],
              message:
                '[架构红线] authorization 禁止引入 ai 与业务记账模块；仅允许 organization 最小 Membership 读契约与 prisma/auth 类型（技术方案 §4.1）。',
            },
          ],
        },
      ],
    },
  },
  // audit 仅依赖 prisma 与 authorization 装饰器，禁止引入业务模块与 ai；
  // 且不得提供任何 update/delete 变更接口（由 API 测试与审查兜底）
  {
    files: ['services/chat/src/audit/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/src/ai',
                '**/src/ai/**',
                '**/ai',
                '**/ai/**',
                '**/src/account',
                '**/src/account/**',
                '**/account/**',
                '**/src/plan',
                '**/src/plan/**',
                '**/plan/**',
                '**/src/proposal',
                '**/src/proposal/**',
                '**/proposal/**',
                '**/src/transaction',
                '**/src/transaction/**',
                '**/transaction/**',
                '**/src/usage',
                '**/src/usage/**',
                '**/usage/**',
                '**/src/correction',
                '**/src/correction/**',
                '**/correction/**',
                '**/src/reminder',
                '**/src/reminder/**',
                '**/reminder/**',
                '**/src/report',
                '**/src/report/**',
                '**/report/**',
                '**/src/home',
                '**/src/home/**',
                '**/home/**',
                '**/src/onboarding',
                '**/src/onboarding/**',
                '**/onboarding/**',
                '**/src/settings',
                '**/src/settings/**',
                '**/settings/**',
                '**/src/data-request',
                '**/src/data-request/**',
                '**/data-request/**',
                // 评审 N-01：organization → audit（同事务审计）为既定单向依赖，
                // audit 作为叶子模块禁止反向引入 organization（防循环依赖）；rate/currency 同属业务模块
                '**/src/organization',
                '**/src/organization/**',
                '**/organization/**',
                '**/src/rate',
                '**/src/rate/**',
                '**/rate/**',
                '**/src/currency',
                '**/src/currency/**',
                '**/currency/**',
              ],
              message:
                '[架构红线] audit 禁止引入 ai 与业务模块，仅记录不参与业务决策；且严禁提供 update/delete 变更接口（技术方案 §5.1/§13.2）。',
            },
          ],
        },
      ],
    },
  },
];
