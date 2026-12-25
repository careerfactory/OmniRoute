import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { test } from "node:test";
import { forwardSmartAipackImageEdit } from "../../open-sse/handlers/imageGeneration/smartAipackEdits.ts";

const imageBytes = Buffer.from([255, 216, 255, 0, 10, 12, 255, 217]);
const input = {
  model: "gpt-image-2.5-flare",
  prompt: "Replace the background",
  imageBytes,
  imageMime: "image/jpeg",
  size: null,
  providerToken: "fixture",
  signal: new AbortController().signal,
} as const;

test("MIE receives exact original bytes and omits unset size", async () => {
  let posts = 0;
  const result = await forwardSmartAipackImageEdit(
    { ...input, provider: "mie-image", mieUrl: "https://fixture.test/v1/images/edits" },
    async (url, init) => {
      posts++;
      const req = new Request(url, init);
      assert.equal(new URL(req.url).pathname, "/v1/images/edits");
      assert.equal(req.method, "POST");
      const form = await req.formData();
      assert.equal(form.get("size"), null);
      assert.equal(form.get("model"), "gpt-image-2.5-flare");
      assert.equal(form.get("response_format"), "b64_json");
      assert.deepEqual(Buffer.from(await (form.get("image") as File).arrayBuffer()), imageBytes);
      return Response.json({
        data: [{ b64_json: "AA==" }],
        id: "mie-123",
        usage: {
          input_tokens: 91,
          output_tokens: 12,
          input_tokens_details: { image_tokens: 80, text_tokens: 11, cached_tokens: 0 },
        },
      });
    }
  );
  assert.equal(posts, 1);
  assert.ok(result.ok);
  assert.equal(result.providerRequestId, "mie-123");
  assert.equal(result.usage?.input_tokens, 91);
  assert.equal(result.usage?.cache_read_input_tokens, 0);
  assert.equal(result.usage?.cache_creation_input_tokens, undefined);
  assert.equal(result.usage?.input_tokens_details?.image_tokens, 80);
});

test("Seedream receives the original data URL and an exact size; 401 never rotates keys", async () => {
  let posts = 0;
  const result = await forwardSmartAipackImageEdit(
    { ...input, provider: "or", model: "bytedance-seed/seedream-5-0-flash", size: "3840x2160" },
    async (url, init) => {
      posts++;
      assert.equal(url, "https://openrouter.ai/api/v1/images");
      assert.equal(init?.method, "POST");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      assert.deepEqual(body.input_references, [
        {
          type: "image_url",
          image_url: { url: `data:image/jpeg;base64,${imageBytes.toString("base64")}` },
        },
      ]);
      assert.deepEqual(body.provider, { allow_fallbacks: false });
      assert.equal(body.size, "3840x2160");
      assert.equal(body.response_format, "b64_json");
      return new Response("fixture error", { status: 401 });
    }
  );
  assert.equal(posts, 1);
  assert.ok(!result.ok);
  assert.equal(result.dispatchState, "rejected");
});

test("missing image produces zero posts", async () => {
  const result = await forwardSmartAipackImageEdit(
    { ...input, provider: "or", imageBytes: Buffer.alloc(0) },
    async () => {
      assert.fail("provider received an empty reference");
    }
  );
  assert.ok(!result.ok);
  assert.equal(result.dispatchState, "not_sent");
});

test("provider disconnect and stalled body each produce one physical POST", async () => {
  let posts = 0;
  const server = createServer((req, res) => {
    assert.equal(req.method, "POST");
    posts++;
    req.resume();
    req.on("end", () => {
      if (req.url === "/drop") req.socket.destroy();
      else {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"data":[');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    const dropped = await forwardSmartAipackImageEdit({
      ...input,
      provider: "mie-image",
      mieUrl: `${url}/drop`,
    });
    assert.ok(!dropped.ok);
    assert.equal(dropped.dispatchState, "unknown");
    assert.equal(posts, 1);
    const stalled = await forwardSmartAipackImageEdit({
      ...input,
      provider: "mie-image",
      mieUrl: `${url}/stall`,
      timeoutMs: 100,
    });
    assert.ok(!stalled.ok);
    assert.equal(stalled.status, 504);
    assert.equal(stalled.dispatchState, "unknown");
    assert.equal(posts, 2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
