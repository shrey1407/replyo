import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores([
    '**/dist/',
    '**/coverage/',
    'docs/',
    '.claude/',
    '**/.next/',
    '**/next-env.d.ts',
    'playwright-report/',
    'test-results/',
  ]),
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
      globals: { ...globals.node },
    },
    rules: {
      // Logs go through the masking logger (D-023), never console.
      'no-console': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    files: ['apps/dashboard/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // The developer kit runs in browsers (and React Native): no Node globals.
    files: ['packages/client/**/*.{ts,tsx}', 'packages/react/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // The bubble and link pages run in visitors' browsers; the loader may leave a hint for the
    // site's developer in the console.
    files: ['apps/web-chat/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    rules: { 'no-console': ['error', { allow: ['warn', 'info'] }] },
  },
  {
    // Command-line tools talk to people through the terminal.
    files: ['scripts/**', 'eval/**', 'apps/web-chat/build.mjs'],
    rules: { 'no-console': 'off' },
  },
);
