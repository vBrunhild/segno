import { recommended } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    printWidth: 80,
    // The beans CLI writes its own files, and prose keeps its line breaks.
    ignorePatterns: ["**/*.md", ".beans.yml"],
  },
  lint: {
    extends: [recommended],
    options: { typeAware: true, typeCheck: true, denyWarnings: true },
    rules: {
      // Segno builds on the unstable workflow, cluster and AI modules, and pins the Effect version.
      "effecttsgo/unstable-api-usage": "off",
    },
    overrides: [
      {
        // Spikes are finished experiments. They stay as they were when their tests passed.
        files: ["spikes/**"],
        rules: {
          "effecttsgo/any-unknown-in-error-context": "off",
          "effecttsgo/prefer-typed-schema-decoder": "off",
          "effecttsgo/schema-class-missing-brand": "off",
          "effecttsgo/schema-number": "off",
          "effecttsgo/unsafe-effect-type-assertion": "off",
          "typescript/no-duplicate-type-constituents": "off",
          "typescript/no-floating-promises": "off",
        },
      },
    ],
  },
});
