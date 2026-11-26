// Default ESLint flat config scaffolded by the factory pipeline (seeded only when
// typescript-eslint is declared). It parses TypeScript without type-aware rules, so
// it does not depend on the tsconfig layout. Extend it for your project as needed.
import tseslint from 'typescript-eslint'

export default [
    {
        // .claude/ holds agent worktrees, .stryker-tmp/ mutation sandboxes, .github/scripts/ a generated bundle.
        ignores: [
            'dist/**',
            'build/**',
            'coverage/**',
            'node_modules/**',
            'reports/**',
            '.claude/**',
            '.stryker-tmp/**',
            '.github/scripts/**',
        ],
    },
    {
        files: ['**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
        languageOptions: {
            parser: tseslint.parser,
            ecmaVersion: 'latest',
            sourceType: 'module',
        },
        linterOptions: {
            reportUnusedDisableDirectives: 'error',
        },
        rules: {
            'no-debugger': 'error',
            'no-var': 'error',
            'prefer-const': 'warn',
        },
    },
]
