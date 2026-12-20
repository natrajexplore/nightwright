import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

export default defineConfig(
  { ignores: ['coverage/', 'dist/', 'node_modules/', 'state/', 'worktrees/'] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // AGENTS.md: keep functions small. ESLint has no cognitive-complexity
      // rule built in; cyclomatic complexity is the closest check without a
      // new dependency. SonarQube enforces cognitive complexity itself.
      complexity: ['error', 15],
      'max-depth': ['error', 4],
    },
  },
  {
    // Plain JavaScript, such as the fixture server of the coverage helper's tests, which the fork's test pattern needs as .mjs.
    files: ['**/*.js', '**/*.mjs'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
