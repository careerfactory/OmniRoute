import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "request-context-"));
process.env.DATA_DIR = dir;
process.env.CONTEXT_LENGTH_OPENROUTER = "200000";
const { handleChatCore } = await import("../../open-sse/handlers/chatCore.ts");
const db = await import("../../src/lib/db/compression.ts");
const core = await import("../../src/lib/db/core.ts");
const original = globalThis.fetch;
const noop = () => {};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const disabled = { id: "context-compression", enabled: false };
const enabledPlugin = { id: "context-compression" };
const parser = { id: "file-parser", pdf: { engine: "native" } };
const compatible = "anthropic-compatible-test";
const endpoints: string[] = [];
let reject: { status: number; message: string; code?: string }[] = [];
type WirePart = {
  text: string;
  image_url: { url: string };
  source: { url: string; data: string };
  content: WirePart[];
  tool_use_id: string;
};
type WireBody = {
  messages: { content: WirePart[]; tool_call_id?: string }[];
  plugins?: unknown[];
  max_tokens?: number;
  max_completion_tokens?: number;
};
const sent: WireBody[] = [];
test.before(async () => {
  await db.updateCompressionSettings({ enabled: true, defaultMode: "off", autoTriggerTokens: 0 });
  globalThis.fetch = async (url, init) => {
    endpoints.push(String(url));
    sent.push(JSON.parse(String(init?.body)));
    const problem = reject.shift();
    if (problem) return Response.json({ error: problem }, { status: problem.status });
    if (JSON.parse(String(init?.body)).stream)
      return new Response(
        'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } }
      );
    if (String(url).includes("/messages"))
      return Response.json({
        id: "msg-1",
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 1 },
      });
    return Response.json({
      choices: [{ message: { role: "assistant", content: "OK" } }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    });
  };
});
test.after(() => {
  globalThis.fetch = original;
  core.closeDbInstance();
  rmSync(dir, { recursive: true, force: true });
});
async function send(
  body: Record<string, unknown>,
  provider = "openrouter",
  endpoint = "/v1/chat/completions"
) {
  return handleChatCore({
    body,
    modelInfo: { provider, model: body.model },
    credentials: {
      apiKey: "test-key",
      ...(provider === compatible
        ? { providerSpecificData: { baseUrl: "https://openrouter.ai/api/v1" } }
        : {}),
    },
    log: { debug: noop, info: noop, warn: noop, error: noop },
    clientRawRequest: {
      endpoint,
      headers: new Map([["x-omniroute-compression", "aggressive"]]),
      body: structuredClone(body),
    },
    connectionId: null,
    onCredentialsRefreshed: noop,
    onRequestSuccess: noop,
    onStreamFailure: noop,
    onDisconnect: noop,
    userAgent: "test",
    comboName: null,
  });
}
test("R2 retains original task and ordered image bytes despite global compression", async () => {
  for (const model of ["openai/gpt-6.1-sol", "anthropic/claude-sonnet-4.6"]) {
    for (const n of [3, 2, 1])
      for (const enabled of [undefined, true]) {
        const urls = Array.from(
          { length: n },
          (_, i) => "data:image/png;base64," + String.fromCharCode(65 + i).repeat(578394)
        );
        const messages = [
          {
            role: "user",
            content: [
              { type: "text", text: "word: DIAMOND" },
              ...urls.map((url) => ({ type: "image_url", image_url: { url } })),
            ],
          },
          { role: "assistant", content: "OK" },
          { role: "user", content: "Which word?" },
        ];
        const result = await send({
          model,
          stream: false,
          messages,
          ...(enabled ? { plugins: [{ id: "context-compression" }] } : {}),
        });
        assert.equal(result.success, true);
        const actual = sent.at(-1)!.messages;
        assert.equal(actual.length, 3);
        assert.equal(actual[0].content[0]?.text, "word: DIAMOND");
        assert.deepEqual(
          actual[0].content.slice(1).map((p) => hash(p.image_url.url)),
          urls.map(hash)
        );
      }
  }
});
const sample = {
  model: "openai/gpt-6.1-sol",
  messages: [
    { role: "user", content: "first" },
    { role: "assistant", content: "middle" },
    { role: "user", content: "last" },
  ],
};
test("JSON and SSE: validate before fetch and force a single opt-out on the wire", async () => {
  for (const stream of [false, true]) {
    for (const plugins of [
      [enabledPlugin, disabled],
      ...[null, 1, "true", 0].map((enabled) => [{ ...enabledPlugin, enabled }]),
    ]) {
      const n = sent.length;
      const result = await send({ ...sample, stream, plugins });
      assert.equal(result.response.status, 400);
      assert.equal((await result.response.json()).error.param, "plugins");
      assert.equal(sent.length, n);
    }
    for (const plugins of [
      undefined,
      [],
      [parser],
      [enabledPlugin],
      [{ ...enabledPlugin, enabled: true }],
      [disabled],
      [parser, enabledPlugin, { id: "other", data: 7 }],
    ]) {
      const result = await send({ ...sample, stream, plugins });
      assert.equal(result.response.status, 200);
      await result.response.text();
      const expected = plugins?.some((p) => p.id === disabled.id)
        ? plugins.map((p) => (p.id === disabled.id ? disabled : p))
        : [...(plugins ?? []), disabled];
      assert.deepEqual(sent.at(-1)!.plugins, expected);
    }
  }
});
test("compatible Messages upstream preserves plugin order, file bytes, captions and original limits", async () => {
  const data = "A".repeat(578394);
  for (const endpoint of ["/v1/chat/completions", "/v1/responses", "/v1/messages"]) {
    const plugins = [parser, enabledPlugin, { id: "other" }];
    const file = "data:application/pdf;base64," + data;
    const body = endpoint.endsWith("responses")
      ? {
          input: [
            {
              type: "message",
              role: "user",
              content: [
                { type: "input_text", text: "caption" },
                { type: "input_file", filename: "x.pdf", file_data: file },
              ],
            },
          ],
          max_output_tokens: 128,
        }
      : {
          max_tokens: 128,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "caption" },
                endpoint.endsWith("messages")
                  ? {
                      type: "document",
                      source: { type: "base64", media_type: "application/pdf", data },
                    }
                  : { type: "file", file: { filename: "x.pdf", file_data: file } },
              ],
            },
          ],
        };
    const result = await send(
      { model: sample.model, stream: false, plugins, ...body },
      compatible,
      endpoint
    );
    assert.equal(result.response.status, 200);
    const wire = sent.at(-1)!;
    assert.equal(new URL(endpoints.at(-1)!).pathname, "/api/v1/messages");
    assert.deepEqual(wire.plugins, [parser, disabled, { id: "other" }]);
    assert.equal(wire.messages[0].content[0].text, "caption");
    assert.equal(hash(wire.messages[0].content[1].source.data), hash(data));
    assert.equal(wire.max_tokens, 128, endpoint);
  }
});
test("other providers receive only unrelated plugins", async () => {
  await send({ ...sample, plugins: [enabledPlugin, parser] }, "openai");
  assert.deepEqual(sent.at(-1)!.plugins, [parser]);
  await send({ ...sample, plugins: [disabled] }, "openai");
  assert.ok(!("plugins" in sent.at(-1)!));
});
test("confirmed overflow is terminal by default, one safe middle retry on opt-in", async () => {
  const problem = {
    status: 400,
    message: "This model's maximum context length is 8000 tokens",
    code: "context_length_exceeded",
  };
  for (const enabled of [false, true]) {
    const before = sent.length;
    reject = [problem, ...(enabled ? [problem] : [])];
    const result = await send({ ...sample, plugins: enabled ? [enabledPlugin] : [] });
    assert.equal(result.response.status, 400);
    const { error } = await result.response.json();
    assert.equal(error.code, "context_length_exceeded");
    assert.equal(error.param, "messages");
    assert.equal(error.message.includes("enable the"), !enabled);
    assert.equal(sent.length - before, enabled ? 2 : 1);
    for (const b of sent.slice(before)) assert.deepEqual(b.plugins, [disabled]);
  }
  reject = [problem];
  const result = await send({ ...sample, plugins: [enabledPlugin] });
  assert.equal(result.success, true);
  assert.deepEqual(
    sent.at(-1)!.messages.map((m) => m.content),
    ["first", "last"]
  );
  for (const status of [400, 413]) {
    reject = [{ status, message: "bad MIME type" }];
    const failure = await send({ ...sample, plugins: [enabledPlugin] });
    assert.equal(failure.response.status, status);
    assert.notEqual((await failure.response.json()).error.code, "context_length_exceeded");
  }
});
test("parallel requests cannot inherit compression; tool output survives R2", async () => {
  const messages = [
    sample.messages[0],
    {
      role: "assistant",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
    },
    {
      role: "tool",
      tool_call_id: "call_1",
      content: [
        { type: "text", text: "DIAMOND" },
        {
          type: "image_url",
          image_url: { url: "data:image/png;base64," + "B".repeat(578394 * 3) },
        },
      ],
    },
    sample.messages[2],
  ];
  const before = sent.length;
  await Promise.all(
    [undefined, [enabledPlugin]].map((plugins) => send({ ...sample, messages, plugins }))
  );
  for (const b of sent.slice(before)) {
    assert.equal(b.messages.length, 4);
    assert.equal(b.messages[2].tool_call_id, "call_1");
    assert.equal(
      hash(JSON.stringify(b.messages[2].content)),
      hash(JSON.stringify(messages[2].content))
    );
  }
});
test("local fit uses only the available window, keeps tool pairs whole and never re-compresses", async () => {
  process.env.CONTEXT_LENGTH_OPENROUTER = "8192";
  try {
    const messages = [
      sample.messages[0],
      { role: "assistant", content: "x".repeat(28000) },
      sample.messages[2],
    ];
    const count = sent.length;
    const cases = await Promise.all(
      [undefined, [enabledPlugin], [disabled]].map((plugins) =>
        send({ ...sample, messages, plugins, max_tokens: 2000 })
      )
    );
    assert.ok(cases.every((c) => c.success));
    assert.deepEqual(
      sent
        .slice(count)
        .map((b) => b.messages.length)
        .sort(),
      [2, 3, 3]
    );
    assert.ok(sent.slice(count).every((b) => (b.max_tokens ?? b.max_completion_tokens) === 2000));
    await send({ ...sample, messages, plugins: [enabledPlugin], max_tokens: 256 });
    assert.equal(sent.at(-1)!.messages.length, 3);
    const before = sent.length;
    const impossible = await send({
      ...sample,
      messages: [{ role: "user", content: "x".repeat(36000) }],
      plugins: [enabledPlugin],
    });
    assert.equal(impossible.response.status, 400);
    assert.equal(sent.length, before);
    reject = [{ status: 400, message: "prompt is too long" }];
    const failure = await send({ ...sample, messages, plugins: [enabledPlugin], max_tokens: 2000 });
    assert.equal(failure.response.status, 400);
    assert.equal(sent.length, before + 1);
  } finally {
    process.env.CONTEXT_LENGTH_OPENROUTER = "200000";
  }
});
test("an upstream error after SSE content stays structured and cannot restart generation", async () => {
  const { createSSEStream } = await import("../../open-sse/utils/stream.ts");
  for (const mode of ["passthrough", "translate"] as const) {
    const failures: unknown[] = [];
    const transform = createSSEStream({
      mode,
      sourceFormat: "openai",
      targetFormat: mode === "translate" ? "claude" : "openai",
      contextCompression: true,
      onFailure: (f) => {
        failures.push(f);
        return true;
      },
    });
    const content =
      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}\n\n';
    const wire = await new Response(new Response(content).body!.pipeThrough(transform)).text();
    assert.match(wire, /context_length_exceeded/);
    assert.doesNotMatch(wire, /enable the|\[DONE\]/);
    assert.equal(failures.length, 1);
  }
});
test("OpenRouter Messages transport keeps R2 images in original tasks and tool results on retries", async () => {
  for (const model of ["openai/gpt-6.1-sol", "anthropic/claude-sonnet-4.6"])
    for (const n of [1, 2, 3])
      for (const enabled of [false, true]) {
        const data = Array.from({ length: n }, (_, i) =>
          String.fromCharCode(65 + i).repeat(578394)
        );
        const content = [
          { type: "text", text: "DIAMOND" },
          ...data.map((b) => ({
            type: "image_url",
            image_url: { url: "data:image/png;base64," + b },
          })),
        ];
        for (const tool of [false, true]) {
          const messages = tool
            ? [
                sample.messages[0],
                {
                  role: "assistant",
                  tool_calls: [
                    { id: "call_1", type: "function", function: { name: "read", arguments: "{}" } },
                  ],
                },
                { role: "tool", tool_call_id: "call_1", content },
                sample.messages[2],
              ]
            : [{ role: "user", content }, sample.messages[1], sample.messages[2]];
          const result = await send(
            { model, messages, stream: false, plugins: enabled ? [enabledPlugin] : undefined },
            compatible
          );
          assert.equal(result.success, true);
          const b = sent.at(-1)!;
          assert.deepEqual(b.plugins, [disabled]);
          const parts = tool ? b.messages[2].content[0].content : b.messages[0].content;
          assert.equal(parts[0].text, "DIAMOND");
          assert.deepEqual(
            parts.slice(1).map((p) => hash(p.source.data)),
            data.map(hash)
          );
          if (tool) assert.equal(b.messages[2].content[0].tool_use_id, "call_1");
        }
      }
});
test("compatible URL files stay native and keep the independent parser", async () => {
  for (const [type, url] of [
    ["image_url", "https://example.invalid/x.png"],
    ["file", "https://example.invalid/doc.pdf"],
  ]) {
    const part =
      type === "file"
        ? { type, file: { filename: "x.pdf", file_data: url } }
        : { type, image_url: { url } };
    const before = sent.length;
    await send(
      {
        ...sample,
        messages: [{ role: "user", content: [{ type: "text", text: "caption" }, part] }],
        plugins: [parser, enabledPlugin],
      },
      compatible
    );
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1)!.messages[0].content[1].source.url, url);
    assert.deepEqual(sent.at(-1)!.plugins, [parser, disabled]);
  }
});
test("OpenRouter retry after real provider rejection has exactly one disabled directive", async () => {
  reject = [{ status: 400, message: "prompt is too long" }];
  const before = sent.length;
  const result = await send({ ...sample, plugins: [parser, enabledPlugin] }, compatible);
  assert.equal(result.success, true);
  assert.equal(sent.length, before + 2);
  for (const wire of sent.slice(before)) assert.deepEqual(wire.plugins, [parser, disabled]);
});
test("an unknown compatible model window cannot be inferred from its name", async () => {
  const text = "x".repeat(1650000);
  const messages = [sample.messages[0], { role: "assistant", content: text }, sample.messages[2]];
  const result = await send({ ...sample, messages, plugins: [enabledPlugin] }, compatible);
  assert.equal(result.success, true);
  assert.equal(sent.at(-1)!.messages.length, 3);
  assert.equal(hash(sent.at(-1)!.messages[1].content[0].text), hash(text));
});
test("URL fallback applies OpenRouter override at the final destination", async () => {
  const { BaseExecutor } = await import("../../open-sse/executors/base.ts");
  const executor = new BaseExecutor("test-compatible", {
    baseUrls: [
      "https://primary.invalid/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
    ],
  });
  const fetchBefore = globalThis.fetch;
  const before = sent.length;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("primary.invalid")) {
      sent.push(JSON.parse(String(init?.body)));
      throw new Error("synthetic transport failure");
    }
    return fetchBefore(url, init);
  };
  try {
    await executor.execute({
      model: sample.model,
      body: { ...sample, plugins: [parser] },
      clientPlugins: [enabledPlugin, parser],
      credentials: { apiKey: "test-key" },
      stream: false,
    });
    assert.equal(sent.length, before + 2);
    assert.deepEqual(sent[before].plugins, [parser]);
    assert.deepEqual(sent[before + 1].plugins, [disabled, parser]);
  } finally {
    globalThis.fetch = fetchBefore;
  }
});
