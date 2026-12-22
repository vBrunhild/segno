/** Spike 2: a real provider, whose API code pi-ai loads lazily, called against a local server. */
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";

const baseUrl = process.argv[2];
if (!baseUrl) throw new Error("usage: provider <base-url>");

const models = createModels();
models.setProvider(anthropicProvider());
const model = models.getModels("anthropic")[0];
if (!model) throw new Error("no anthropic model");
const message = await models.completeSimple(
  { ...model, baseUrl },
  { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
  { apiKey: "test-key", maxRetries: 0 },
);
console.log(
  JSON.stringify({
    stopReason: message.stopReason,
    error: message.errorMessage,
  }),
);
