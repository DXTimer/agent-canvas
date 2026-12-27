import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "third_party/**",
      "packages/skills-manager-host/target/**",
      ".evaluation-artifacts/**",
      "**/dist/**",
      "**/build/**",
      "**/.build/**",
      "packages/desktop/src-tauri/target/**",
      "packages/desktop/bootstrap-dist/**",
      "packages/desktop/runtime/**",
      "packages/desktop/frameworks/**",
      "packages/desktop/release/**",
      "coverage/**",
      ".turbo/**",
      ".vite/**",
      "tmp/**",
      ".tmp/**",
      "data/**",
      "docs/prior-art/**/node_modules/**",
      "**/*.jsonl",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: [
      "packages/daemon/src/sessions/provider-runtime/claude/claude-profile-config.ts",
      "packages/daemon/src/sessions/runtime-environment-policy.ts",
      "packages/daemon/src/sessions/provider-runtime/claude/claude-profile-bindings.ts",
      "packages/shared/src/claude-runtime.ts",
      "packages/shared/src/provider-continuation.ts",
      "packages/daemon/src/sessions/provider-runtime/claude/claude-profile-continuation.ts",
      "packages/shared/src/claude-profile-status.ts",
      "packages/daemon/src/sessions/provider-runtime/claude/claude-profile-status-policy.ts",
      "packages/daemon/src/sessions/provider-runtime/claude/claude-profile-status-service.ts",
      "packages/daemon/src/sessions/provider-runtime/claude/claude-profile-status-ports.ts",
      "packages/control/src/fleet-control/claude-profile-ui-model.ts",
      "packages/control/src/fleet-control/claude-usage-ui-model.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "react",
                "react/*",
                "@anthropic-ai/*",
                "node:fs",
                "node:fs/*",
                "node:child_process",
                "node:os",
                "**/http",
                "**/http-*",
                "**/agent-runtime-environment",
                "**/claude-runtime-context",
                "**/claude-profile-probe",
                "**/claude-profile-observation-host",
                "**/data/client*",
              ],
              message:
                "Provider configuration policy consumes explicit context; host effects belong in an adapter.",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        { name: "process", message: "Capture host environment in the runtime context adapter." },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
          message: "Pass time explicitly into provider policy.",
        },
      ],
    },
  },
  {
    files: ["**/*.{js,jsx,ts,tsx,mjs,cjs}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.browser,
        ...globals.node,
        ...globals.es2022,
      },
    },
    rules: {
      eqeqeq: ["warn", "smart"],
      "no-control-regex": "off",
      "no-console": "off",
      "no-debugger": "warn",
      "no-empty": "warn",
      "no-useless-assignment": "warn",
      "no-useless-escape": "warn",
      "no-unused-vars": "off",
      "prefer-const": "warn",
      "@typescript-eslint/ban-ts-comment": [
        "warn",
        {
          "ts-ignore": "allow-with-description",
          minimumDescriptionLength: 3,
        },
      ],
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    files: ["**/*.{jsx,tsx}"],
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      "react-hooks/exhaustive-deps": "warn",
      "react-hooks/rules-of-hooks": "error",
    },
  },
  {
    /**
     * Type-aware, daemon only, one rule.
     *
     * The daemon's writes are moving off the main thread cluster by cluster,
     * which turns synchronous call sites into asynchronous ones a few dozen at
     * a time. A missed `await` in that work is silent: it compiles, it lints,
     * and it converts an ordered write into fire-and-forget with its rejection
     * dropped — the exact failure this migration has spent its length trying to
     * make impossible rather than merely unlikely.
     *
     * Narrow on purpose. Type-aware linting is what makes the rule possible and
     * costs real time, so it is scoped to the package that needs it and to the
     * single rule that earns it, rather than adopting a whole recommended set
     * and the noise that comes with it. The daemon had zero violations when this
     * was turned on, so it starts as a ratchet, not a cleanup.
     */
    files: ["packages/daemon/src/**/*.ts"],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
    },
  },
  {
    files: ["scripts/**/*.{js,mjs,cjs,ts}", "*.config.{js,mjs,cjs,ts}"],
    languageOptions: {
      globals: { Bun: "readonly" },
    },
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
);
