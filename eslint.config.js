import plugin from '@typescript-eslint/eslint-plugin';
import parser from '@typescript-eslint/parser';

export default [
  { ignores: ['**/node_modules/**', '**/dist/**', '**/target/**', '**/coverage/**', 'rust-reference/**'] },
  {
    files: ['packages/core/**/*.ts', 'test-equivalence/**/*.ts', 'bench/**/*.ts', 'kernels/*.ts','packages/cairo/*.ts'],
    languageOptions: { parser },
    rules: {
      'no-constant-condition': 'error',
      'no-debugger': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-fallthrough': 'error',
      'no-unreachable': 'error',
      'no-self-assign': 'error',
      'valid-typeof': 'error',
      'eqeqeq': 'error',
    },
  },
  {
    files: ['packages/core/test/**/*.ts'],
    plugins: { '@typescript-eslint': plugin },
    rules: { '@typescript-eslint/no-explicit-any': 'error' },
  },
  {
    files: ['packages/core/src/**/*.ts'],
    plugins: { '@typescript-eslint': plugin },
    languageOptions: { parserOptions: { project: './packages/core/tsconfig.build.json' } },
    rules: {
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      '@typescript-eslint/no-unsafe-call': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
];
