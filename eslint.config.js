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
    // 纯业务核心：不依赖 DOM、Node、React、数据库或平台。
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
    // 共享同步内核：纯 TypeScript，客户端与服务端共用；不依赖 DOM、Node、React、数据库或平台。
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
    // UI：只调用注入的服务；不直接联网、不访问本地库、不碰浏览器存储与平台 API。
    files: ['packages/ui/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': restrictedImports([
        'node:*',
        '@tripatlas/local-data',
        '@tripatlas/sync',
        '@capacitor/*',
        '**/apps/**',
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
    },
  },
  {
    // 本地壳与根入口不得引入在线壳/MUI/Emotion/路由，避免把在线 UI 带进移动端包。
    files: [
      'packages/ui/src/index.ts',
      'packages/ui/src/AppRoot.tsx',
      'packages/ui/src/local/**/*.{ts,tsx}',
    ],
    rules: {
      'no-restricted-imports': restrictedImports([
        '@tripatlas/ui/online',
        '@tripatlas/ui/online/*',
        '**/online/**',
        '@mui/*',
        '@mui',
        '@emotion/*',
        '@emotion',
        'react-router',
        'react-router-dom',
        'react-router/*',
      ]),
    },
  },
  {
    // 移动端：不引入在线壳/MUI/Emotion/路由，也不直接依赖服务端同步内核包。
    files: ['apps/mobile/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': restrictedImports([
        '@tripatlas/ui/online',
        '@tripatlas/ui/online/*',
        '@mui/*',
        '@mui',
        '@emotion/*',
        '@emotion',
        'react-router',
        'react-router-dom',
        'react-router/*',
        '@tripatlas/sync',
      ]),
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
      'eslint.config.js',
    ],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
  },
);
