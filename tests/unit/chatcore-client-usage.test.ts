import { test } from "node:test";
import assert from "node:assert/strict";
import { applyClientUsage } from "../../open-sse/handlers/chatCore/clientUsage.ts";
import { setBufferTokensCache } from "../../open-sse/utils/usageTracking.ts";

test("JSON without upstream usage preserves the legacy cost estimate", () => {
  setBufferTokensCache(2000);
  const body = { messages: [{ role: "user", content: "hello" }] };
  const response = {
    choices: [{ message: { content: "abc" } }],
    usage: undefined,
  } as Parameters<typeof applyClientUsage>[0];
  const billing = applyClientUsage(response, body, "openai");
  const usage = response.usage as Record<string, number | boolean>;
  assert.equal(usage.estimated, true);
  assert.equal(usage.completion_tokens, 2);
  assert.deepEqual(billing, {
    ...usage,
    prompt_tokens: Number(usage.prompt_tokens) + 2000,
    total_tokens: Number(usage.total_tokens) + 2000,
  });
});
