import js from '@eslint/js';
import prettier from 'eslint-config-prettier/flat';
import globals from 'globals';

export default [
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
  js.configs.recommended,
  {
    // Keep what eslint 8's `eslint:recommended` enforced: later majors changed
    // both the rule set and some rule defaults.
    rules: {
      // Defaults that got looser or stricter.
      'no-constant-condition': ['error', { checkLoops: 'all' }],
      'no-shadow-restricted-names': ['error', { reportGlobalThis: false }],
      // Dropped from the recommended set.
      'no-inner-declarations': ['error', 'functions', { blockScopedFunctions: 'disallow' }],
      // Added to the recommended set.
      'no-constant-binary-expression': 'off',
      'no-empty-static-block': 'off',
      'no-unassigned-vars': 'off',
      'no-unused-private-class-members': 'off',
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
    },
  },
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.browser,
        ...globals.es2022,
        ...globals.jest,
      },
    },
    rules: {
      'no-unused-vars': [
        'error',
        // eslint 8 did not check unused `catch` bindings.
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      'prefer-const': 'error',
      'no-var': 'error',
    },
  },
  {
    // Test files frequently assign setup vars for readability and use the
    // jasmine-style `fail` helper; keep unused-var hygiene as a warning here.
    files: ['tests/**/*.js'],
    rules: {
      'no-unused-vars': 'warn',
    },
  },
  prettier,
];
