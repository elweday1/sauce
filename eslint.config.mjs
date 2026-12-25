import js from '@eslint/js';
import globals from 'globals';
import svelte from 'eslint-plugin-svelte';
import tseslint from 'typescript-eslint';
import svelteConfig from './svelte.config.js';

export default tseslint.config(
	{
		ignores: [
			'dist/**',
			'node_modules/**',
			'core/**',
			'assets/**',
			'presets/**',
			'**/*.d.ts'
		]
	},
	js.configs.recommended,
	...tseslint.configs.recommended,
	...svelte.configs['flat/recommended'],
	{
		languageOptions: {
			globals: {
				...globals.es2024,
				console: 'readonly',
				setTimeout: 'readonly',
				clearTimeout: 'readonly',
				setInterval: 'readonly',
				clearInterval: 'readonly',
				queueMicrotask: 'readonly',
				performance: 'readonly',
				TextEncoder: 'readonly',
				TextDecoder: 'readonly',
				ARGV: 'readonly'
			}
		},
		rules: {
			// GJS GI bindings are dynamically typed; allow pragmatic `any` while keeping real bug checks strict
			'@typescript-eslint/no-explicit-any': 'off',
			'@typescript-eslint/no-unused-expressions': 'off',
			// Reactive facet object literals & GJS D-Bus exported objects require `const self = this`
			'@typescript-eslint/no-this-alias': 'off',
			'@typescript-eslint/no-unused-vars': [
				'warn',
				{
					argsIgnorePattern: '^_',
					varsIgnorePattern: '^_',
					caughtErrorsIgnorePattern: '^_'
				}
			],
			'no-unused-vars': 'off',
			'no-empty': ['warn', { allowEmptyCatch: true }],
			'no-constant-condition': ['error', { checkLoops: 'allExceptWhileTrue' }],
			'no-useless-assignment': 'warn',
			'preserve-caught-error': 'warn',
			'prefer-const': 'warn',

			// High-signal Svelte 5 & reactivity rules tuned for GTK4 custom renderer
			'svelte/require-each-key': 'warn',
			'svelte/no-at-html-tags': 'off',
			'svelte/no-navigation-without-resolve': 'off',
			'svelte/no-dom-manipulating': 'off',
			'svelte/no-raw-special-elements': 'off',
			// Internal caches (icon/thumbnail/widget Maps & Sets) are intentionally non-reactive in GTK4 GJS
			'svelte/prefer-svelte-reactivity': 'off',
			'svelte/no-reactive-reassign': 'error',
			'svelte/infinite-reactive-loop': 'error',
			'svelte/no-dupe-else-if-blocks': 'error',
			'svelte/no-dupe-on-directives': 'error',
			'svelte/no-dupe-style-properties': 'error',
			'svelte/no-unused-svelte-ignore': 'warn'
		}
	},
	{
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				parser: tseslint.parser,
				extraFileExtensions: ['.svelte'],
				svelteConfig
			}
		},
		rules: {
			// `export type { ... }` inside Svelte `<script lang="ts">` triggers false positive under ESLint 10
			'no-import-assign': 'off',
			// Svelte 5 `$props()` destructuring with `$bindable()` requires `let`
			'prefer-const': 'off'
		}
	},
	{
		files: [
			'src/gtk/**/*.{ts,js,svelte}',
			'src/host/**/*.{ts,js,svelte}',
			'src/sys/**/*.{ts,js,svelte}',
			'src/ui/**/*.{ts,js,svelte}',
			'src/HostApp.svelte'
		],
		rules: {
			'svelte/require-each-key': 'error',
			'svelte/no-unused-svelte-ignore': 'error',
			'no-eval': 'error',
			'no-implied-eval': 'error',
			'no-new-func': 'error'
		}
	},
	{
		files: ['**/*.mjs', 'eslint.config.mjs', 'svelte.config.js'],
		languageOptions: {
			globals: {
				...globals.node
			}
		}
	}
);
