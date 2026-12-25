import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("trusted edits uses the current persisted key and stores minimal import telemetry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omni-smartaipack-edits-"));
  process.env.DATA_DIR = dir;
  process.env.API_KEY_SECRET = randomUUID();
  process.env.AI_GATEWAY_ADMISSION_INTERNAL_TOKEN = "fixture-edit-internal";
  const { GET, POST } = await import("../../src/app/api/v1/images/edits/route.ts");
  const { createApiKey, revokeApiKey, updateApiKeyPermissions } =
    await import("../../src/lib/db/apiKeys.ts");
  const { createProviderNode } = await import("../../src/lib/db/providers/nodes.ts");
  const { createProviderConnection } = await import("../../src/lib/db/providers.ts");
  const { closeDbInstance } = await import("../../src/lib/db/core.ts");
  const { getCallLogs, getCallLogById } = await import("../../src/lib/usage/callLogs.ts");

  let posts = 0;
  let body: Buffer | null = null;
  const server = createServer(async (req, res) => {
    ++posts;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    body = Buffer.concat(chunks);
    assert.equal(req.url, "/v1/images/edits");
    assert.equal(req.headers.authorization, "Bearer fixture-provider");
    res.writeHead(200, { "content-type": "application/json", "x-request-id": "fixture-request" });
    res.end(
      JSON.stringify({
        data: [{ b64_json: "aW1hZ2U=" }],
        usage: { input_tokens: 80, output_tokens: 15, input_tokens_details: { cached_tokens: 10 } },
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const node = await createProviderNode({
      id: "openai-compatible-fixture-edits",
      type: "openai-compatible",
      name: "Fixture MIE Image",
      prefix: "mie-image",
      baseUrl,
    });
    const connection = await createProviderConnection({
      provider: node.id,
      authType: "apikey",
      name: "Pay Per Request Img",
      apiKey: "fixture-provider",
      isActive: true,
      providerSpecificData: { baseUrl },
    });
    const { id: keyId } = await createApiKey("Fixture image key", "fixture-device");
    const model = "mie-image/gpt-image-2.5-flare";
    const operationId = "45473053-fca1-4b27-af52-769c99ef3821";
    const url = "http://localhost/api/v1/images/edits";
    const headers = {
      "x-ai-gateway-admission-token": "fixture-edit-internal",
      "x-omniroute-image-edit-key-id": keyId,
      "x-omniroute-image-edit-operation-id": operationId,
      "x-omniroute-image-edit-provider-node-id": String(node.id),
      "x-omniroute-image-edit-connection-id": String(connection.id),
    };
    const request = (overrides: Record<string, string> = {}) => {
      const form = new FormData();
      form.append(
        "image",
        new Blob([new Uint8Array([255, 250, 0, 17])], { type: "image/jpeg" }),
        "confidential.jpg"
      );
      form.append("model", model);
      form.append("prompt", "confidential fixture prompt");
      return new Request(url, {
        method: "POST",
        headers: { ...headers, ...overrides },
        body: form,
      });
    };

    assert.equal(
      (await GET(new Request(url, { headers }))).headers.get("X-SmartAIPack-Image-Edits"),
      "1"
    );
    assert.equal(
      (await POST(request({ "x-ai-gateway-admission-token": "untrusted" }), {})).status,
      403
    );
    assert.equal(
      (await POST(request({ "x-omniroute-image-edit-key-id": "forged" }), {})).status,
      403
    );

    await updateApiKeyPermissions(keyId, { allowedEndpoints: ["chat"], allowedModels: [model] });
    assert.equal((await POST(request(), {})).status, 403);
    assert.equal(posts, 0);

    await updateApiKeyPermissions(keyId, {
      allowedEndpoints: ["images"],
      allowedModels: [model],
      allowedConnections: [String(connection.id)],
    });
    const response = await POST(request(), {});
    assert.equal(response.status, 200);
    assert.equal(posts, 1);
    assert.ok(body && (body as Buffer).includes(Buffer.from([255, 250, 0, 17])));
    const payload = await response.json();
    assert.equal(payload.providerRequestId, "fixture-request");

    closeDbInstance();
    const logs = await getCallLogs();
    assert.equal(logs.length, 1);
    const summary = logs[0];
    const detail = await getCallLogById(summary.id);
    assert.equal(summary.internalImageEdit.operationId, operationId);
    assert.deepEqual(detail?.internalImageEdit, summary.internalImageEdit);
    assert.deepEqual(summary.tokens, {
      in: 80,
      out: 15,
      cacheRead: 10,
      cacheWrite: null,
      reasoning: null,
      compressed: null,
    });
    assert.equal(detail?.requestBody, null);
    assert.equal(detail?.responseBody, null);
    assert.doesNotMatch(JSON.stringify(detail), /confidential|aW1hZ2U=|fixture-provider/);

    await revokeApiKey(keyId);
    assert.equal((await POST(request(), {})).status, 403);
    assert.equal(posts, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDbInstance();
    rmSync(dir, { recursive: true, force: true });
  }
});
