import { randomUUID } from "node:crypto";
import { proxyFetch } from "../../utils/proxyFetch.ts";
const OPENROUTER_EDITS_ENDPOINT = "https://openrouter.ai/api/v1/images";

const MAX_RESPONSE_BYTES = 72 * 1024 * 1024;

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === "object" ? (value as JsonRecord) : {};
}

function metric(...candidates: unknown[]): number | undefined {
  return candidates.find(
    (value): value is number =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0
  );
}

function detail(image: unknown, text: unknown, cached?: unknown) {
  const imageTokens = metric(image);
  const textTokens = metric(text);
  const cachedTokens = metric(cached);
  if (imageTokens === undefined && textTokens === undefined && cachedTokens === undefined) {
    return undefined;
  }
  return { image_tokens: imageTokens, text_tokens: textTokens, cached_tokens: cachedTokens };
}

export function normalizeSmartAipackImageUsage(raw: unknown) {
  const usage = record(raw);
  const input = record(usage.input_tokens_details ?? usage.prompt_tokens_details);
  const output = record(usage.output_tokens_details ?? usage.completion_tokens_details);
  const cost = usage.cost;
  const normalized = {
    input_tokens: metric(usage.input_tokens, usage.prompt_tokens),
    output_tokens: metric(usage.output_tokens, usage.completion_tokens),
    cache_read_input_tokens: metric(usage.cache_read_input_tokens, input.cached_tokens),
    cache_creation_input_tokens: metric(
      usage.cache_creation_input_tokens,
      input.cache_write_tokens
    ),
    input_tokens_details: detail(input.image_tokens, input.text_tokens, input.cached_tokens),
    output_tokens_details: detail(output.image_tokens, output.text_tokens),
    cost: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined,
    cost_invalid:
      Object.hasOwn(usage, "cost") &&
      cost !== null &&
      !(typeof cost === "number" && Number.isFinite(cost) && cost >= 0)
        ? true
        : undefined,
  };
  return Object.values(normalized).some((value) => value !== undefined) ? normalized : null;
}

export type SmartAipackImageUsage = ReturnType<typeof normalizeSmartAipackImageUsage>;

type ImageEditRequest = {
  provider: "mie-image" | "or";
  model: string;
  prompt: string;
  imageBytes: Buffer;
  imageMime: string;
  size: string | null;
  mieUrl?: string;
  providerToken: string;
  signal: AbortSignal;
  timeoutMs?: number;
};

type ImageEditResponse =
  | {
      ok: true;
      status: number;
      image: string;
      usage: SmartAipackImageUsage;
      providerRequestId: string | null;
    }
  | {
      ok: false;
      status: number;
      code: string;
      dispatchState: "not_sent" | "rejected" | "unknown";
      usage?: SmartAipackImageUsage;
      providerRequestId: string | null;
    };

function buildMieBody(input: ImageEditRequest): { body: BodyInit; contentType: string } {
  const boundary = `----OmniRouteImageEdit${randomUUID()}`;
  const field = (name: string, value: string) =>
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
    );
  const chunks: Buffer[] = [
    field("model", input.model),
    field("prompt", input.prompt),
    field("n", "1"),
    field("response_format", "b64_json"),
  ];
  if (input.size) chunks.push(field("size", input.size));
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="image"\r\nContent-Type: ${input.imageMime}\r\n\r\n`
    ),
    input.imageBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`)
  );
  return {
    body: Buffer.concat(chunks) as unknown as BodyInit,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function buildOpenRouterImageEditBody(input: ImageEditRequest): string {
  return JSON.stringify({
    model: input.model,
    prompt: input.prompt,
    n: 1,
    response_format: "b64_json",
    provider: { allow_fallbacks: false },
    ...(input.size ? { size: input.size } : {}),
    input_references: [
      {
        type: "image_url",
        image_url: { url: `data:${input.imageMime};base64,${input.imageBytes.toString("base64")}` },
      },
    ],
  });
}

async function readProviderJson(response: Response): Promise<JsonRecord> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty image response");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("Image response exceeds permitted bytes");
      }
      chunks.push(chunk.value);
    }
    return record(JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")));
  } finally {
    reader.releaseLock();
  }
}

function requestId(value: unknown): string | null {
  return typeof value === "string" && /^[\w.:/-]{1,160}$/.test(value) ? value : null;
}

const fetchOnce: typeof fetch = (url, init) => proxyFetch(url, init, { profile: "image-edits" });

export async function forwardSmartAipackImageEdit(
  input: ImageEditRequest,
  fetchImpl: typeof fetch = fetchOnce
): Promise<ImageEditResponse> {
  const url = input.provider === "or" ? OPENROUTER_EDITS_ENDPOINT : input.mieUrl;
  if (
    !url ||
    !input.providerToken ||
    input.signal.aborted ||
    !["image/jpeg", "image/png", "image/webp"].includes(input.imageMime) ||
    input.imageBytes.length === 0
  ) {
    return {
      ok: false,
      status: 503,
      code: "image_route_unavailable",
      dispatchState: "not_sent",
      providerRequestId: null,
    };
  }
  const { body, contentType } =
    input.provider === "or"
      ? { body: buildOpenRouterImageEditBody(input), contentType: "application/json" }
      : buildMieBody(input);
  const deadline = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs ?? 300_000)]);
  let providerRequestId: string | null = null;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${input.providerToken}`, "Content-Type": contentType },
      body,
      redirect: "error",
      signal: deadline,
    });
    providerRequestId =
      requestId(response.headers.get("x-request-id")) ||
      requestId(response.headers.get("x-generation-id"));
    if (!response.ok) {
      await response.body?.cancel();
      const rejected = [400, 401, 403, 404, 413, 415, 422, 429].includes(response.status);
      return {
        ok: false,
        status:
          response.status === 429
            ? 429
            : rejected && ![401, 403, 404].includes(response.status)
              ? 422
              : 502,
        code:
          response.status === 429
            ? "rate_limited"
            : rejected && ![401, 403, 404].includes(response.status)
              ? "image_request_rejected"
              : "provider_error",
        dispatchState: rejected ? "rejected" : "unknown",
        providerRequestId,
      };
    }
    const data = await readProviderJson(response);
    providerRequestId = requestId(data.id) || providerRequestId;
    const usage = normalizeSmartAipackImageUsage(data.usage);
    const image =
      Array.isArray(data.data) && data.data.length === 1 ? record(data.data[0]).b64_json : null;
    if (typeof image !== "string" || !image) {
      return {
        ok: false,
        status: 502,
        code: "invalid_provider_response",
        dispatchState: "unknown",
        usage,
        providerRequestId,
      };
    }
    return {
      ok: true,
      status: 200,
      image,
      usage,
      providerRequestId,
    };
  } catch {
    return {
      ok: false,
      status: deadline.aborted ? 504 : 502,
      code: deadline.aborted ? "provider_timeout" : "provider_error",
      dispatchState: "unknown",
      providerRequestId,
    };
  }
}
