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
    // Spikes are finished experiments that will be deleted.
    ignorePatterns: ["spikes/**"],
  },
});
