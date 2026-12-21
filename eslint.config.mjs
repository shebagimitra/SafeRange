import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import saferange from './scripts/eslint-plugin-saferange.mjs';

const ENV_MESSAGE = 'Read settings through src/shared/config.ts; do not access process.env directly.';

export default defineConfig(
  { ignores: ['node_modules/**', 'tools/**', 'static/**', 'dist/**', 'coverage/**'] },
  js.configs.recommended,
  tseslint.configs.strict,
  {
    files: ['src/**/*.ts', 'tests/**/*.ts'],
    languageOptions: { globals: globals.node },
    plugins: { saferange },
    rules: {
      // Errors must never be swallowed.
      'no-empty': ['error', { allowEmptyCatch: false }],
      'saferange/no-swallowed-catch': 'error',

      // process.env only via src/shared/config.ts (re-enabled there below).
      'no-restricted-properties': ['error', { object: 'process', property: 'env', message: ENV_MESSAGE }],
      'no-restricted-syntax': [
        'error',
        { selector: "MemberExpression[property.name='env'][object.property.name='process']", message: ENV_MESSAGE },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'process', message: ENV_MESSAGE },
            { name: 'node:process', message: ENV_MESSAGE },
          ],
        },
      ],

      // Layer boundaries: components import only src/contracts/, src/shared/, and their own folder.
      'saferange/component-boundaries': 'error',

      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    files: ['src/shared/config.ts'],
    rules: {
      'no-restricted-properties': 'off',
      'no-restricted-syntax': 'off',
      'no-restricted-imports': 'off',
    },
  },
);
