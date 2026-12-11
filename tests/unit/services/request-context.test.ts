import test from "node:test";
import assert from "node:assert/strict";
import {
  fitContext,
  confirmedOverflow,
  contextFailure,
  upstreamPlugins,
} from "../../../open-sse/services/requestContext.ts";
import { withEarlyStreamKeepalive } from "../../../open-sse/utils/earlyStreamKeepalive.ts";
const img = { type: "image_url", image_url: { url: "https://example.invalid/i.png" } };
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }, img] });
const response = { role: "assistant", content: "OK" };
const messages = [user("first"), response, user("middle"), response, user("last")];
test("count limit keeps balanced edges and all system instructions", () => {
  const fit = fitContext({ messages }, { window: 500, maxMessages: 4 });
  assert.deepEqual(fit.body.messages, [...messages.slice(0, 2), ...messages.slice(-2)]);
  const system = { role: "developer", content: "rules" };
  const protectedFit = fitContext(
    { messages: [...messages.slice(0, 2), system, ...messages.slice(2)] },
    { window: 500, maxMessages: 3 }
  );
  assert.deepEqual(protectedFit.body.messages, [messages[0], system, messages[4]]);
  assert.ok(fitContext({ messages }, { window: 500, maxMessages: 1 }).overflow);
});
test("image-only skips compression; mixed output and budgets apply independently", () => {
  const body = { messages, max_completion_tokens: 64, tools: [{ description: "x".repeat(200) }] };
  assert.equal(fitContext(body, { window: 1, outputs: ["image"] }).body, body);
  const fit = fitContext(body, { window: 136, outputs: ["text", "image"] });
  assert.ok(fit.removed > 0);
  assert.equal(fit.body.max_completion_tokens, 64);
  assert.equal(fit.body.messages.at(-1), messages[4]);
  assert.equal(fit.body.messages[0], messages[0]);
  assert.equal(fitContext(body, { window: 250, imageTokens: 100 }).overflow, true);
});
test("all parallel calls and delayed outputs stay atomic in the three formats", () => {
  const groups = [
    [
      { role: "assistant", tool_calls: [{ id: "a" }, { id: "b" }] },
      { role: "tool", tool_call_id: "a", content: [img] },
      { role: "tool", tool_call_id: "b", content: "ok" },
    ],
    [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "a" },
          { type: "tool_use", id: "b" },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: [img] }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] },
    ],
    [
      { type: "function_call", call_id: "a" },
      { type: "function_call", call_id: "b" },
      { type: "function_call_output", call_id: "a", output: [img] },
      { type: "function_call_output", call_id: "b", output: "ok" },
    ],
  ];
  for (const [i, group] of groups.entries()) {
    const key = i === 2 ? "input" : "messages";
    const seq = [messages[0], ...group, messages[4]];
    const fit = fitContext({ [key]: seq }, { window: 500, maxMessages: seq.length - 1 });
    assert.deepEqual(fit.body[key], [messages[0], messages[4]]);
    assert.ok(fitContext({ [key]: seq.slice(0, -1) }, { window: 500, maxMessages: 2 }).overflow);
  }
});
test("unknown media size waits for provider; extracted text counted once", () => {
  const msg = {
    role: "user",
    content: [
      { type: "input_file", file_data: "A".repeat(500000), extracted_text: "x".repeat(200) },
    ],
  };
  assert.equal(fitContext({ input: [msg] }, { window: 60 }).overflow, false);
  assert.equal(fitContext({ input: [msg] }, { window: 40 }).overflow, true);
  assert.equal(confirmedOverflow(413, "prompt too long"), false);
  assert.equal(confirmedOverflow(400, "invalid file format"), false);
  assert.equal(confirmedOverflow(400, "unsupported MIME type"), false);
  assert.deepEqual(upstreamPlugins({ transforms: ["middle-out"] }, [], true).transforms, []);
});
test("early keepalive carries an in-band context error without a status rewrite", async () => {
  const result = await withEarlyStreamKeepalive(
    new Promise<Response>((resolve) =>
      setTimeout(() => resolve(contextFailure(true, "input").response), 20)
    ),
    { thresholdMs: 1 }
  );
  assert.equal(result.status, 200);
  assert.match(await result.text(), /event: error\ndata: .*context_length_exceeded/);
});
