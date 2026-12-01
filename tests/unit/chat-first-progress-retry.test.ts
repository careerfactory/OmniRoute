import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import {
  executeWithFirstProgressRetry,
  resolveFirstProgressRetry,
} from "../../open-sse/handlers/chatCore/firstProgressRetry.ts";

const metadata = 'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n';
const completion = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';
const done = "data: [DONE]\n\n";

test("shares one text timeout across models and preserves media and long-running requests", (t) => {
  const env = "OMNIROUTE_CHAT_FIRST_PROGRESS_TIMEOUT_MS";
  const before = process.env[env];
  t.after(() => {
    if (before === undefined) delete process.env[env];
    else process.env[env] = before;
  });
  process.env[env] = "45000";
  const route = {
    provider: "openrouter",
    model: "deepseek/deepseek-v4.1-flash",
    endpoint: "/v1/chat/completions",
    longRunning: false,
  };
  const body = { messages: [{ role: "user", content: "a".repeat(100_000) }], max_tokens: 10_000 };

  for (const [provider, model] of [
    ["openrouter", "openai/gpt-6.1-sol"],
    ["openai-compatible-chat", "claude-sonnet-4-6"],
    ["openai-compatible-chat", "gpt-5.5"],
    ["moonshot", "kimi-k3"],
  ]) {
    const args = { ...route, provider, model };
    assert.equal(resolveFirstProgressRetry({ ...args, body: {} })?.firstAttemptMs, 45_000);
    assert.deepEqual(resolveFirstProgressRetry({ ...args, body }), {
      firstAttemptMs: 75_000,
      retryMs: 30_000,
    });
    assert.equal(
      resolveFirstProgressRetry({ ...args, body: { reasoning_effort: "medium" } })?.firstAttemptMs,
      75_000
    );
  }
  assert.equal(body.max_tokens, 10_000);
  for (const override of [
    { endpoint: "/v1/messages" },
    { endpoint: "/v1/images/generations" },
    { model: "google/gemini-3.1-flash-image-preview" },
    { provider: "openai", model: "gpt-image-2" },
    { body: { modalities: ["text", "image"] } },
    { body: { tools: [{ type: "image_generation" }] } },
    { longRunning: true },
    { body: { reasoning_effort: "high" } },
    { body: { reasoning: { exclude: true } } },
    { body: { thinking: { type: "enabled", budget_tokens: 1024 } } },
    { body: { messages: [{ content: "a".repeat(240_000) }] } },
  ]) {
    assert.equal(resolveFirstProgressRetry({ ...route, body, ...override }), null);
  }
  const vision = {
    messages: [
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: "https://example.com/image.png" } }],
      },
    ],
  };
  assert.equal(resolveFirstProgressRetry({ ...route, body: vision })?.firstAttemptMs, 45_000);
  process.env[env] = "28000";
  assert.deepEqual(resolveFirstProgressRetry({ ...route, body: {} }), {
    firstAttemptMs: 28000,
    retryMs: 28000,
  });
  process.env[env] = "0";
  assert.equal(resolveFirstProgressRetry({ ...route, body: {} }), null);
});
test("aborts a real HTTP request before the second dispatch, for both stalls and stops at two", async (t) => {
  let mode = "metadata";
  let dispatches = 0;
  const events: string[] = [];
  const server = createServer((req, res) => {
    const number = ++dispatches;
    req.resume();
    events.push(`dispatch-${number}`);
    res.on("close", () => events.push(`close-${number}`));
    const stall = mode === "always" || number === 1;
    if (stall && mode !== "metadata") return;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (stall) {
      res.write(": OPENROUTER PROCESSING\n\n" + metadata);
    } else {
      res.end(completion + done);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const phases: string[] = [];
  const run = () =>
    executeWithFirstProgressRetry({
      budgets: { firstAttemptMs: 150, retryMs: 350 },
      signal: new AbortController().signal,
      execute: (signal, awaitProgress) =>
        awaitProgress(async () => ({
          response: await fetch(origin, { method: "POST", body: "{}", signal }),
        })),
      onRetry: (phase) => phases.push(phase),
    });

  const { result, streamReady } = await run();
  assert.equal(streamReady, true);
  assert.equal(await result.response.text(), completion + done);
  assert.deepEqual(phases, ["stream"]);
  assert.deepEqual(events.slice(0, 3), ["dispatch-1", "close-1", "dispatch-2"]);

  mode = "headers";
  events.length = 0;
  dispatches = 0;
  await (await run()).result.response.text();
  assert.deepEqual(phases, ["stream", "headers"]);
  assert.deepEqual(events.slice(0, 3), ["dispatch-1", "close-1", "dispatch-2"]);

  mode = "always";
  dispatches = 0;
  await assert.rejects(run(), { code: "CHAT_FIRST_PROGRESS_TIMEOUT", status: 504 });
  assert.equal(dispatches, 2);
});

test("preserves partial events and a slow stream after reasoning, tool output or a finish event", async () => {
  const capture = new TextEncoder();
  for (const progress of [
    'data: {"choices":[{"delta":{"reasoning_details":[{"type":"reasoning.encrypted","data":"x"}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"check"}}]}}]}\n\n',
    'data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\n',
    'data: {"error":{"message":"provider error"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"working"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
  ]) {
    const client = new AbortController();
    let finish!: () => void;
    let attemptSignal: AbortSignal | undefined;
    const { result } = await executeWithFirstProgressRetry({
      budgets: { firstAttemptMs: 80, retryMs: 40 },
      signal: client.signal,
      execute: (signal, awaitProgress) =>
        awaitProgress(async () => {
          attemptSignal = signal;
          const response = new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                const split = Math.floor(progress.length / 2);
                controller.enqueue(capture.encode(metadata + progress.slice(0, split)));
                controller.enqueue(capture.encode(progress.slice(split)));
                finish = () => {
                  controller.enqueue(capture.encode(done));
                  controller.close();
                };
              },
            }),
            { headers: { "content-type": "text/event-stream" } }
          );
          return { response };
        }),
      onRetry: () => assert.fail("already received progress"),
    });
    await delay(100);
    assert.equal(attemptSignal?.aborted, false);
    finish();
    assert.equal(await result.response.text(), metadata + progress + done);
    client.abort();
    assert.equal(attemptSignal?.aborted, true);
  }
});

test("client cancellation and an expired retry queue never dispatch a new request", async () => {
  const client = new AbortController();
  let dispatches = 0;
  await assert.rejects(
    executeWithFirstProgressRetry({
      budgets: { firstAttemptMs: 40, retryMs: 30 },
      signal: client.signal,
      execute: (signal, awaitProgress) =>
        awaitProgress(async () => {
          dispatches++;
          client.abort();
          signal.throwIfAborted();
          return { response: new Response() };
        }),
      onRetry: () => assert.fail("client disconnected"),
    }),
    { name: "AbortError" }
  );
  assert.equal(dispatches, 1);

  dispatches = 0;
  let runs = 0;
  await assert.rejects(
    executeWithFirstProgressRetry({
      budgets: { firstAttemptMs: 40, retryMs: 30 },
      signal: new AbortController().signal,
      async execute(signal, awaitProgress) {
        if (++runs === 2) await delay(70);
        return awaitProgress(async () => {
          dispatches++;
          await delay(1000, undefined, { signal });
          return { response: new Response() };
        });
      },
      onRetry: () => {},
    }),
    { code: "CHAT_FIRST_PROGRESS_TIMEOUT" }
  );
  assert.equal(dispatches, 1);
  assert.equal(runs, 2);
});

test("explicit provider responses retain their status and do not trigger a deadline retry", async () => {
  const response = new Response('{"error":"rate limited"}', { status: 429 });
  const { result, streamReady } = await executeWithFirstProgressRetry({
    budgets: { firstAttemptMs: 80, retryMs: 40 },
    signal: new AbortController().signal,
    execute: (_, awaitProgress) => awaitProgress(async () => ({ response })),
    onRetry: () => assert.fail("upstream replied with a rate limit"),
  });
  assert.equal(streamReady, false);
  assert.equal(result.response, response);
});

test("an explicit provider error leaves existing executor recovery in control", async () => {
  const response = new Response(completion + done, {
    headers: { "content-type": "text/event-stream" },
  });
  const { result, streamReady } = await executeWithFirstProgressRetry({
    budgets: { firstAttemptMs: 25, retryMs: 25 },
    signal: new AbortController().signal,
    execute: (signal, awaitProgress) =>
      awaitProgress(async ({ onUpstreamResponse, singleUpstreamAttempt }) => {
        assert.equal(singleUpstreamAttempt, false);
        onUpstreamResponse?.(429);
        await delay(60);
        assert.equal(signal.aborted, false);
        return { response };
      }),
    onRetry: () => assert.fail("executor owns its 429 recovery"),
  });
  assert.equal(streamReady, false);
  assert.equal(await result.response.text(), completion + done);
});

test("single-attempt operation stops at its deadline and lets the caller choose the next provider", async () => {
  let dispatches = 0;
  await assert.rejects(
    executeWithFirstProgressRetry({
      budgets: { firstAttemptMs: 20, retryMs: 20 },
      signal: new AbortController().signal,
      singleAttempt: true,
      execute: (signal, awaitProgress) =>
        awaitProgress(async (options) => {
          assert.equal(options.singleUpstreamAttempt, true);
          dispatches++;
          await delay(200, undefined, { signal });
          return { response: new Response() };
        }),
      onRetry: () => assert.fail("same-provider retry must be disabled"),
    }),
    { code: "CHAT_FIRST_PROGRESS_TIMEOUT", status: 504 }
  );
  assert.equal(dispatches, 1);
});
