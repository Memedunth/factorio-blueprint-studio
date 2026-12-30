import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/dist/**', 'apps/web/dist-types/**', '**/.work/**', 'apps/web/wasm/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_'
      }]
    }
  },
  {
    files: ['packages/ir/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: ['@fbs/*', 'react', 'react-dom', 'pako', 'highs']
      }]
    }
  },
  {
    files: ['packages/data/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: ['@fbs/engine', '@fbs/renderer', '@fbs/solver-highs', '@fbs/web', 'react', 'react-dom', 'highs']
      }]
    }
  },
  {
    files: ['packages/engine/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        // The engine runs both in the browser and in a Worker: no Node modules (`node:fs`, `node:crypto`…).
        patterns: ['@fbs/data', '@fbs/renderer', '@fbs/solver-highs', '@fbs/web', 'react', 'react-dom', 'highs', 'node:*']
      }],
      'no-restricted-globals': ['error', 'window', 'document']
    }
  },
  {
    // The HiGHS planner: the only package allowed to use the `highs` WASM solver.
    files: ['packages/solver-highs/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: ['@fbs/data', '@fbs/renderer', '@fbs/web', 'react', 'react-dom']
      }],
      'no-restricted-globals': ['error', 'window', 'document']
    }
  },
  {
    files: ['packages/renderer/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: ['@fbs/data', '@fbs/engine', '@fbs/solver-highs', '@fbs/web', 'react', 'react-dom', 'highs']
      }]
    }
  },
  {
    // Game map generator: pure math without other packages, so it works both in a Worker and in tools.
    files: ['packages/mapgen/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['@fbs/*', 'react', 'react-dom', 'highs', 'node:*'] }],
      'no-restricted-globals': ['error', 'window', 'document']
    }
  },
  {
    // The npm package: assembles the engine for Node.js, without the site and the renderer.
    files: ['packages/cli/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['@fbs/renderer', '@fbs/mapgen', '@fbs/web', 'react', 'react-dom'] }],
      'no-restricted-globals': ['error', 'window', 'document']
    }
  },
  {
    files: ['packages/cli/**/*.mjs'],
    languageOptions: { globals: { console: 'readonly', process: 'readonly', URL: 'readonly' } }
  },
  {
    // Offline build scripts of our own sprites (Node.js) and a local viewer (browser).
    files: ['tools/own-sprites/*.mjs'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly'
      }
    }
  },
  {
    ignores: ['tools/own-sprites/out/**']
  }
);
