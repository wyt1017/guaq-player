// ESLint flat config（ESLint 9/10）
// 渲染层 src/ 使用 React 规则；electron/ 与 server/ 为纯 Node 环境。
import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import eslintConfigPrettier from 'eslint-config-prettier'

const baseTypescriptConfig = tseslint.configs.recommended

export default tseslint.config(
  {
    ignores: ['dist/**', 'dist-electron/**', 'release/**', 'node_modules/**', '.electron-data/**'],
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...baseTypescriptConfig, eslintConfigPrettier],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  // 渲染层 React 环境
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: { ecmaFeatures: { jsx: true } },
      globals: { ...globals.browser },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.flat.recommended.rules,
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },
  // Node 环境：Electron 主进程、preload、服务端、可独立发布的插件包
  {
    files: [
      'electron/**/*.ts',
      'server/**/*.ts',
      'vite.config.ts',
      'scripts/**/*.mjs',
      'packages/**/*.{js,mjs,cjs}',
    ],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  // 插件包是 CommonJS（.cjs）
  {
    files: ['packages/**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
    },
  },
  // 根配置脚本
  {
    files: ['*.{js,mjs,cjs}'],
    languageOptions: {
      globals: { ...globals.node },
    },
  },
)
