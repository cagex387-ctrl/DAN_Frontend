import js from '@eslint/js';
import globals from 'globals';

// The backend had no linter, which is how an unused import sat in routes/alerts.js next to a patch
// that had silently failed to apply - nothing was looking. These rules are chosen to catch that
// class of mistake rather than to enforce a style: an unused import usually means an edit that only
// half landed, and an undefined variable means a rename that missed a call site.
export default [
  { ignores: ['node_modules/**', 'data/**'] },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-undef': 'error',
      // An empty catch is how "never let logging break a write" is written throughout this codebase,
      // so it is allowed - but it must carry a comment saying why.
      'no-empty': ['error', { allowEmptyCatch: true }],
      eqeqeq: ['error', 'smart'],
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
];
