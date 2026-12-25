import {
  IMAGE_EDIT_MAX_FILE_BYTES,
  IMAGE_EDIT_MAX_REQUEST_BYTES,
} from "@/shared/utils/internalImageEditAuth";
import {
  getApiKeyById,
  getProviderConnections,
  getProviderNodes,
  isModelAllowedForKey,
  resolveProxyForConnection,
} from "@/lib/localDb";
import { saveCallLog } from "@/lib/usageDb";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import { getProviderCredentials, isValidApiKey } from "@/sse/services/auth";
import { resolveImageBaseUrl } from "@omniroute/open-sse/handlers/imageGeneration.ts";
import { forwardSmartAipackImageEdit } from "@omniroute/open-sse/handlers/imageGeneration/smartAipackEdits.ts";
import { runWithProxyContext } from "@omniroute/open-sse/utils/proxyFetch.ts";

const MODEL =
  /^(?:mie-image\/gpt-image-2\.[56]-(?:flare|sunburst)|bytedance-seed\/seedream-5-0-flash)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const MIME = new Set(["image/jpeg", "image/png", "image/webp"]);

export function smartAipackEditResponse(data: unknown, status: number, dispatchState?: string) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-SmartAIPack-Image-Edits": "1",
      ...(dispatchState ? { "X-SmartAIPack-Image-Edit-Dispatch": dispatchState } : {}),
    },
  });
}

function reject(status: number, code: string) {
  return smartAipackEditResponse({ error: { code } }, status, "not_sent");
}

function identity(request: Request) {
  const operationId = request.headers.get("x-omniroute-image-edit-operation-id");
  const keyId = request.headers.get("x-omniroute-image-edit-key-id");
  const providerId = request.headers.get("x-omniroute-image-edit-provider-node-id");
  const connectionId = request.headers.get("x-omniroute-image-edit-connection-id");
  if (
    !operationId ||
    !UUID.test(operationId) ||
    !keyId ||
    !ID.test(keyId) ||
    !providerId ||
    !ID.test(providerId) ||
    !connectionId ||
    !ID.test(connectionId)
  )
    return null;
  return { operationId, keyId, providerId, connectionId };
}

async function readForm(request: Request) {
  if (!request.headers.get("content-type")?.startsWith("multipart/form-data;")) return null;
  const contentLength = Number(request.headers.get("content-length"));
  if (contentLength > IMAGE_EDIT_MAX_REQUEST_BYTES) return null;
  try {
    const form = await request.formData();
    const fields = [...form.keys()];
    if (
      new Set(fields).size !== fields.length ||
      fields.some((key) => !["model", "prompt", "size", "image"].includes(key))
    ) {
      return null;
    }
    const model = form.get("model");
    const prompt = form.get("prompt");
    const size = form.get("size");
    const image = form.get("image");
    if (
      typeof model !== "string" ||
      !MODEL.test(model) ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 4_000 ||
      (size !== null && (typeof size !== "string" || !/^\d{1,5}x\d{1,5}$/.test(size))) ||
      !image ||
      typeof image === "string" ||
      !MIME.has(image.type) ||
      image.size === 0 ||
      image.size > IMAGE_EDIT_MAX_FILE_BYTES
    ) {
      return null;
    }
    return { model, prompt, size, image };
  } catch {
    return null;
  }
}

function isMieEndpoint(value?: string): boolean {
  try {
    const url = new URL(value ?? "");
    return (
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    );
  } catch {
    return false;
  }
}

export async function handleSmartAipackEdit(request: Request) {
  const ids = identity(request);
  if (!ids) return reject(403, "model_not_allowed");
  const key = await getApiKeyById(ids.keyId);
  if (
    !key ||
    !key.isActive ||
    key.isBanned ||
    key.revokedAt ||
    (key.expiresAt && Date.parse(String(key.expiresAt)) <= Date.now()) ||
    typeof key.key !== "string" ||
    !(await isValidApiKey(key.key))
  ) {
    return reject(403, "model_not_allowed");
  }

  const input = await readForm(request);
  if (!input) return reject(400, "invalid_request");
  const provider = input.model.startsWith("mie-image/") ? "mie-image" : "or";
  const providerModel = provider === "or" ? input.model : input.model.slice("mie-image/".length);
  const [nodes, connections] = await Promise.all([
    getProviderNodes(),
    getProviderConnections({ provider: ids.providerId, isActive: true }),
  ]);
  const node = nodes.find((candidate) => candidate?.id === ids.providerId);
  const connection = connections.find((candidate) => candidate.id === ids.connectionId);
  const matchesProvider =
    node?.prefix === provider || (provider === "or" && ids.providerId === "openrouter");
  if (
    !connection ||
    !matchesProvider ||
    (provider === "mie-image" && connection.name !== "Pay Per Request Img")
  ) {
    return reject(503, "image_route_unavailable");
  }

  // Run the exact same key policy as a client request, with the logical public endpoint
  // and provider-qualified route. The caller's headers never supply the selected key.
  const policyRequest = new Request("http://localhost/v1/images/edits", { method: "POST" });
  const routeModel = `${provider}/${providerModel}`;
  if (!(await isModelAllowedForKey(key.key, routeModel))) return reject(403, "model_not_allowed");
  const policy = await enforceApiKeyPolicy(policyRequest, routeModel, { verifiedKey: key.key });
  if (policy.rejection) {
    const status = policy.rejection.status;
    if (status === 429) return reject(status, "rate_limited");
    if (status >= 500) return reject(status, "image_route_unavailable");
    return reject(status, "model_not_allowed");
  }
  if (
    policy.apiKeyInfo?.id !== ids.keyId ||
    (policy.apiKeyInfo.allowedConnections?.length &&
      !policy.apiKeyInfo.allowedConnections.includes(ids.connectionId))
  ) {
    return reject(403, "model_not_allowed");
  }
  const credentials = await getProviderCredentials(
    ids.providerId,
    null,
    [ids.connectionId],
    routeModel
  );
  if (credentials?.allRateLimited) return reject(429, "rate_limited");
  if (
    !credentials ||
    !("connectionId" in credentials) ||
    credentials.connectionId !== ids.connectionId
  ) {
    return reject(503, "image_route_unavailable");
  }
  const providerToken = credentials.apiKey || credentials.accessToken;
  if (!providerToken) {
    return reject(503, "image_route_unavailable");
  }
  const mieUrl =
    provider === "mie-image"
      ? resolveImageBaseUrl(
          {
            providerSpecificData: { baseUrl: credentials.providerSpecificData.baseUrl },
            baseUrl: node?.baseUrl,
          },
          "",
          "edits"
        )
      : undefined;
  if (provider === "mie-image" && !isMieEndpoint(mieUrl)) {
    return reject(503, "image_route_unavailable");
  }

  const proxy = await resolveProxyForConnection(ids.connectionId);
  const started = Date.now();
  const imageBytes = Buffer.from(await input.image.arrayBuffer());
  const result = await runWithProxyContext(proxy?.proxy ?? null, () =>
    forwardSmartAipackImageEdit({
      provider,
      model: providerModel,
      prompt: input.prompt,
      size: input.size,
      imageBytes,
      imageMime: input.image.type,
      mieUrl,
      providerToken,
      signal: request.signal,
    })
  );
  const usage = result.usage ?? null;
  try {
    await saveCallLog({
      method: "POST",
      path: "/v1/images/edits",
      status: result.status,
      model: routeModel,
      requestedModel: input.model,
      provider: ids.providerId,
      providerModelId: providerModel,
      connectionId: ids.connectionId,
      apiKeyId: ids.keyId,
      apiKeyName: key.name,
      noLog: true,
      duration: Date.now() - started,
      tokens: usage && {
        ...usage,
        // Image API totals already include cached input. The common accounting
        // treats bare input_tokens plus top-level cache fields as Anthropic.
        input: usage.input_tokens,
        output: usage.output_tokens,
      },
      internalImageEdit: {
        operationId: ids.operationId,
        providerRequestId: result.providerRequestId,
        usage,
      },
    });
  } catch {
    console.error("[IMAGE] Failed to persist image edit call log", ids.operationId);
  }
  if (!result.ok) {
    return smartAipackEditResponse(
      { error: { code: result.code } },
      result.status,
      result.dispatchState
    );
  }
  return smartAipackEditResponse(
    {
      data: [{ b64_json: result.image }],
      usage,
      provider,
      connectionId: ids.connectionId,
      providerRequestId: result.providerRequestId,
    },
    200
  );
}
