import { z } from "zod";

const id = "context-compression";
type Body = Record<string, unknown>;
const plugin = z.object({ enabled: z.boolean().optional() });

export function readContextPolicy(plugins: unknown) {
  const entries = Array.isArray(plugins) ? plugins.filter((p) => p?.id === id) : [];
  return {
    invalid: entries.length > 1 || (entries.length === 1 && !plugin.safeParse(entries[0]).success),
    enabled: entries.length === 1 && entries[0].enabled !== false,
    plugins: Array.isArray(plugins) ? plugins : undefined,
  };
}

// Apply after translation. Compatible nodes may have opaque provider IDs.
export function upstreamPlugins(body: Body, plugins: unknown, openRouter: boolean) {
  const source = Array.isArray(plugins) ? plugins : body.plugins;
  if (!Array.isArray(source) && !openRouter) return body;
  const disabled = { id, enabled: false };
  const result: unknown[] = [];
  let found = false;
  for (const item of Array.isArray(source) ? source : []) {
    if (item?.id !== id) result.push(item);
    else if (!found && openRouter) {
      result.push(disabled);
      found = true;
    }
  }
  if (openRouter && !found) result.push(disabled);
  const next = { ...body };
  if (result.length || (Array.isArray(source) && source.length === 0)) next.plugins = result;
  else delete next.plugins;
  if (openRouter && Array.isArray(next.transforms)) {
    next.transforms = next.transforms.filter((t) => t !== "middle-out");
  }
  return next;
}

export function contextErrorFields(enabled: boolean, param: string) {
  const invalid = param === "plugins";
  const code = invalid ? "invalid_request_error" : "context_length_exceeded";
  const message = invalid
    ? "Specify context-compression at most once and use a boolean for enabled."
    : "The request exceeds the model's maximum context length. Reduce the input size" +
      (enabled ? "." : " or enable the context-compression plugin.");
  return { message, type: "invalid_request_error", code, param };
}
export function contextFailure(enabled: boolean, param: string, claude = false) {
  const error = contextErrorFields(enabled, param);
  const { message, code } = error;
  return {
    success: false as const,
    status: 400,
    error: message,
    errorCode: code,
    errorType: error.type,
    response: Response.json(claude ? { type: "error", error } : { error }, { status: 400 }),
  };
}

export function confirmedOverflow(status: number, message: string, code?: unknown) {
  return (
    (status === 400 || status === 422) &&
    (code === "context_length_exceeded" ||
      code === "prompt_too_long" ||
      code === "context_window_exceeded" ||
      code === "context_overflow" ||
      /context_length_exceeded|(?:prompt|input) (?:is )?too long|context overflow|maximum context (?:length )?exceeded|maximum context length is [\d,]+|exceeds? (?:the |this model's |the model's )?(?:maximum )?context (?:length|window|limit)|context (?:length|window) exceeded|too many messages\b/i.test(
        message
      ))
  );
}

type Limits = {
  window: number;
  maxInput?: number | null;
  maxMessages?: number;
  outputs?: string[];
  imageTokens?: number;
};

const media = new Set([
  "image_url",
  "input_image",
  "image",
  "document",
  "file",
  "input_file",
  "input_audio",
  "audio",
  "video_url",
]);
function tokens(value: unknown, limits: Limits): number {
  if (typeof value === "string")
    return /^data:[^,]*;base64,/i.test(value) ? 0 : Math.ceil(value.length / 4);
  if (!value || typeof value !== "object") return 0;
  if (Array.isArray(value)) return value.reduce((n, item) => n + tokens(item, limits), 0);
  const part = value as Body & { type?: string; file?: Body; source?: Body };
  // Unknown binary cost is deferred to upstream. Never infer overflow from transport bytes.
  if (media.has(part.type ?? "") || part.inlineData || part.fileData) {
    const estimate =
      typeof part.type === "string" && part.type.includes("image") ? limits.imageTokens : undefined;
    return (
      (estimate ?? 0) +
      tokens(
        part.text ??
          part.extracted_text ??
          part.file?.text ??
          (part.source?.type === "text" ? part.source.data : undefined),
        limits
      )
    );
  }
  return Object.entries(part).reduce(
    (sum, [key, child]) => sum + (key === "role" || key === "type" ? 0 : tokens(child, limits)),
    0
  );
}

// Intervals connect calls to their results, including interleaved parallel calls.
// A retained interval is always sent verbatim, including attachments and IDs.
function groups(items: Body[], limits: Limits) {
  const ends = items.map((_, i) => i);
  const calls = new Map<string, number>();
  let first = -1;
  let last = -1;
  for (const [i, item] of items.entries()) {
    const parts = Array.isArray(item?.content) ? item.content : [];
    if (
      (item?.role === "user" || typeof item === "string") &&
      (!parts.length || parts.some((p) => p?.type !== "tool_result"))
    ) {
      if (first < 0) first = i;
      last = i;
    }
    for (const call of Array.isArray(item?.tool_calls) ? item.tool_calls : [])
      if (call?.id) calls.set(call.id, i);
    for (const block of [item, ...parts]) {
      if (!block) continue;
      if (block.type === "tool_use" && block.id) calls.set(block.id, i);
      if ((block.type === "function_call" || block.type === "custom_tool_call") && block.call_id)
        calls.set(block.call_id, i);
      const ref =
        block.tool_call_id ??
        block.tool_use_id ??
        (block.type?.endsWith?.("_call_output") ? block.call_id : undefined);
      const start = typeof ref === "string" ? calls.get(ref) : undefined;
      if (typeof start === "number") ends[start] = i;
    }
  }
  const units: { start: number; end: number; cost: number; keep: boolean }[] = [];
  for (let i = 0; i < items.length;) {
    const start = i;
    let end = i,
      cost = 0,
      keep = false;
    while (i <= end) {
      const item = items[i];
      end = Math.max(end, ends[i]);
      keep ||=
        i === 0 ||
        i === first ||
        i === last ||
        i === items.length - 1 ||
        item?.role === "system" ||
        item?.role === "developer";
      cost += 4 + tokens(item, limits);
      i++;
    }
    units.push({ start, end, cost, keep });
  }
  return units;
}

export function fitContext(body: Body, limits: Limits, confirmed = false) {
  // A single native Responses string cannot be reduced. Let the provider
  // establish its actual token count rather than rejecting a heuristic estimate.
  const key = Array.isArray(body.input) ? "input" : "messages";
  const items = body[key];
  const unchanged = { body, removed: 0, overflow: false };
  if (limits.outputs?.length && limits.outputs.every((m) => m.toLowerCase() === "image"))
    return unchanged;
  if (!Array.isArray(items) || !items.length) return unchanged;
  const units = groups(items, limits);
  const reserved = Number(
    body.max_completion_tokens ?? body.max_output_tokens ?? body.max_tokens ?? 0
  );
  const budget = Math.min(limits.window - reserved, limits.maxInput ?? Infinity);
  let cost =
    tokens(
      [
        body.system,
        body.instructions,
        body.tools,
        body.functions,
        body.response_format,
        body.tool_choice,
      ],
      limits
    ) + units.reduce((sum, g) => sum + g.cost, 0);
  let count = items.length;
  const maxCount = limits.maxMessages ?? Infinity;
  const over = () => cost > budget || count > maxCount;
  if (!confirmed && !over()) return unchanged;
  const removed = new Set<number>();
  // On a confirmed overflow without token counts only the protected prefix and
  // suffix are guaranteed to be useful on the single permitted retry.
  const middle = units
    .filter((g) => !g.keep)
    .sort(
      (a, b) =>
        Math.abs(a.start + a.end + 1 - items.length) - Math.abs(b.start + b.end + 1 - items.length)
    );
  for (const group of middle) {
    if (!confirmed && !over()) break;
    for (let i = group.start; i <= group.end; i++) removed.add(i);
    cost -= group.cost;
    count -= group.end - group.start + 1;
  }
  if (over() || !removed.size) return { ...unchanged, overflow: true };
  return {
    body: { ...body, [key]: items.filter((_, i) => !removed.has(i)) },
    removed: removed.size,
    overflow: false,
  };
}
