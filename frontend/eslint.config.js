import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      // Data fetching in effects sets state after an await; the rule's heuristic flags these.
      'react-hooks/set-state-in-effect': 'off',
    },
  },
  {
    // The tooling under test/ is Node, not a browser, and .mjs is not matched by the block above -
    // without this it would go unlinted entirely, which is how an unused import slips through.
    //
    // Browser globals are allowed alongside Node's because parts of these files do not run in
    // Node at all: a function handed to page.evaluate() is serialised and executed inside the
    // page, where `document` and `getComputedStyle` are exactly what it is there to use.
    files: ['test/**/*.mjs'],
    extends: [js.configs.recommended],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
])
