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
];
