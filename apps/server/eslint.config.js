// @ts-check
import js from '@eslint/js';
import tsPlugin from '@typescript-eslint/eslint-plugin';
import tsParser from '@typescript-eslint/parser';

/**
 * 结构性约束的落地点（不是靠自觉，是靠工具层）。
 *
 * 规则一（分享物理隔离 / D-10）：
 *   `src/modules/share/**` 禁止 import `modules/expenses/**`、`modules/members/**`，
 *   也不得直接触碰驱动实现文件。
 *
 * 规则二（审计只增不改 / D-17）：
 *   除 `src/lib/audit.ts` 外，任何位置都不得出现 `UPDATE audit_log` / `DELETE FROM audit_log`
 *   的 SQL 字面量 —— 审计表没有 UPDATE/DELETE 的合法写入口。
 *
 * 规则三（Repository 不得出现方言分支 / D-20）：
 *   `src/modules/**` 内不得访问 `.driver` 属性，也不得 import 具体的驱动实现。
 */
export default [
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**'],
  },
  js.configs.recommended,
  {
    files: ['src/**/*.ts', 'test/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-console': 'off',
      'no-undef': 'off',
    },
  },
  {
    // ── 规则一：分享模块的物理隔离 ──────────────────────────────
    files: ['src/modules/share/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/modules/expenses/**',
                '**/modules/members/**',
                '**/expenses/**',
                '**/members/**',
                '**/db/driver/sqlite*',
                '**/db/driver/postgres*',
              ],
              message:
                '分享模块（D-10 物理隔离）不得 import 记账域 / 成员域 / 具体驱动实现；只允许依赖行程域。',
            },
          ],
        },
      ],
    },
  },
  {
    // ── 规则二：审计只增不改（唯一写入口 lib/audit.ts）──────────
    files: ['src/**/*.ts'],
    ignores: ['src/lib/audit.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "Literal[value=/^(UPDATE\\s+audit_log|DELETE\\s+FROM\\s+audit_log)/i]",
          message: '审计表只增不改：不得出现 UPDATE/DELETE audit_log 的 SQL（唯一写入口是 src/lib/audit.ts）。',
        },
      ],
    },
  },
  {
    // ── 规则三：Repository 层不得出现方言分支（D-20）────────────
    files: ['src/modules/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[property.name='driver']",
          message: 'Repository 不得出现方言分支（.driver）；方言判断只允许出现在 src/db/connection.ts。',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/db/driver/sqlite*', '**/db/driver/postgres*'],
              message: 'Repository 只能依赖 db/driver/types 的 Database 接口，不得 import 具体驱动实现。',
            },
          ],
        },
      ],
    },
  },
];
