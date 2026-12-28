// Lint is for bug classes the type checker cannot see, not for style: the rules of hooks, promises that are
// dropped or passed where a callback's return is ignored, and TanStack Query misuse. typecheck stays the
// main check; add a rule here only for a real class of bug.
import pluginQuery from '@tanstack/eslint-plugin-query'
import reactHooks from 'eslint-plugin-react-hooks'
import { defineConfig } from 'eslint/config'
import tseslint from 'typescript-eslint'

// The client's layers: ui/, design/ and markdown/ are below data/, data/ is below modules/, and shell/, pages/ and
// mobile/ are above them. A lower layer does not import a higher one. (`import()` is not seen by this rule.)
const layer = (files, above, message) => ({
  files: files.map((folder) => `packages/client/src/${folder}/**/*.{ts,tsx}`),
  ignores: ['**/*.test.{ts,tsx}'],
  rules: { 'no-restricted-imports': ['error', { patterns: [{ regex: `^(\\.\\./)+(${above.join('|')})(/|$)`, message }] }] },
})

export default defineConfig(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/test-results/**', '**/playwright-report/**'] },
  {
    files: ['packages/*/src/**/*.{ts,tsx}', 'apps/*/src/**/*.{ts,tsx}', 'apps/e2e/{tests,support}/**/*.ts'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    plugins: {
      '@typescript-eslint': tseslint.plugin,
      'react-hooks': reactHooks,
      '@tanstack/query': pluginQuery,
    },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      // A new member of a union must be handled (or deliberately ignored) everywhere it is switched on.
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      ...pluginQuery.configs['flat/recommended'][0].rules,
    },
  },
  layer(['ui', 'design', 'markdown'], ['data', 'modules', 'shell', 'pages', 'mobile'], 'ui/, design/ and markdown/ are below data/ and the features: move what is shared down, or pass it in.'),
  layer(['data'], ['modules', 'shell', 'pages', 'mobile'], 'data/ is below the features: move what it needs into data/, or let the feature register it.'),
)
