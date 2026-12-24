import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

function restrictedImports(patterns) {
  return ['error', { patterns: patterns.map((group) => ({ group: [group] })) }];
}

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/*.d.ts',
      '.slim/**',
      'apps/mobile/android/**',
      'apps/mobile/capacitor.config.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
  {
    // 纯业务核心：不依赖 DOM、Node、React、数据库或平台包。
    files: ['packages/core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': restrictedImports([
        'node:*',
        'react',
        'react-dom',
        '@tripatlas/local-data',
        '@tripatlas/ui',
        '@capacitor/*',
        '**/apps/**',
      ]),
      'no-restricted-globals': [
        'error',
        'window',
        'document',
        'fetch',
        'localStorage',
        'sessionStorage',
        'indexedDB',
        'process',
      ],
    },
  },
  {
    // 共享同步内核：纯 TypeScript，客户端与服务端共用；不依赖 DOM、Node、React、数据库或平台包。
    files: ['packages/sync/src/**/*.ts'],
    rules: {
      'no-restricted-imports': restrictedImports([
        'node:*',
        'react',
        'react-dom',
        '@tripatlas/local-data',
        '@tripatlas/ui',
        '@capacitor/*',
        '**/apps/**',
      ]),
      'no-restricted-globals': [
        'error',
        'window',
        'document',
        'fetch',
        'localStorage',
        'sessionStorage',
        'indexedDB',
        'process',
      ],
    },
  },
  {
    // 共享 UI：只调用注入的服务与宿主端口；不直接联网、不访问本地库或平台存储，
    // 不直接使用浏览器剪贴板/下载/确认框/历史/地址栏。
    files: ['packages/ui/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': restrictedImports([
        'node:*',
        '@tripatlas/local-data',
        '@tripatlas/sync',
        '@capacitor/*',
        '**/apps/**',
        '@tripatlas/ui/online/*',
      ]),
      'no-restricted-globals': [
        'error',
        'fetch',
        'XMLHttpRequest',
        'localStorage',
        'sessionStorage',
        'indexedDB',
        'process',
      ],
      'no-restricted-properties': [
        'error',
        { object: 'window', property: 'confirm', message: '共享 UI 请使用应用内确认对话框，禁止 window.confirm。' },
        { object: 'window', property: 'history', message: '共享 UI 历史交互请走宿主端口或 react-router。' },
        { object: 'window', property: 'localStorage', message: '浏览器存储由宿主适配器实现，共享 UI 不直接访问。' },
        { object: 'window', property: 'sessionStorage', message: '浏览器存储由宿主适配器实现，共享 UI 不直接访问。' },
        { object: 'window', property: 'indexedDB', message: '浏览器存储由宿主适配器实现，共享 UI 不直接访问。' },
        { object: 'navigator', property: 'clipboard', message: '剪贴板请走宿主端口 copyText。' },
        { object: 'document', property: 'execCommand', message: '剪贴板/下载请走宿主端口。' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.name='window'][property.name='location']",
          message: '共享 UI 禁止直接访问 window.location（地址解析/刷新走宿主端口或 react-router）。',
        },
        {
          selector: "CallExpression[callee.object.name='document'][callee.property.name='createElement'][arguments.0.value='a']",
          message: '文件下载请走宿主端口 saveTextFile/saveBlob。',
        },
      ],
    },
  },
  {
    // 移动端：不直接依赖服务端同步内核包。
    files: ['apps/mobile/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': restrictedImports(['@tripatlas/sync']),
    },
  },
  {
    // Web 宿主：不直接依赖本地数据库或服务端同步内核。
    files: ['apps/web/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': restrictedImports(['@tripatlas/local-data', '@tripatlas/sync']),
    },
  },
  {
    // 本地数据层：平台无关，驱动由各端注入。
    files: ['packages/local-data/src/**/*.ts'],
    rules: {
      'no-restricted-imports': restrictedImports([
        'react',
        'react-dom',
        '@tripatlas/ui',
        '@capacitor/*',
        '**/apps/**',
      ]),
    },
  },
  {
    files: [
      'apps/*/src/**/*.{ts,tsx}',
      'packages/**/test/**/*.{ts,tsx}',
      '**/*.config.ts',
      'scripts/**/*.mjs',
      'packages/core/scripts/**/*.mjs',
      'apps/*/scripts/**/*.mjs',
      'tools/visual/**/*.mjs',
      'eslint.config.js',
    ],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
  },
);
