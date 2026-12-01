import { HTTP_STATUS } from "../../config/constants.ts";
import { ensureStreamReadiness } from "../../utils/streamReadiness.ts";

const MODELS = new Set(["deepseek/deepseek-v4.1-flash", "openai/gpt-6.1-sol"]);
const CHAT_ENDPOINTS = new Set(["/v1/chat/completions", "/api/v1/chat/completions"]);
const RETRY_BUDGET_MS = 30_000;

type Budgets = { firstAttemptMs: number; retryMs: number };

export function resolveFirstProgressRetry({
  apiKeyId,
  connectionId,
  endpoint,
  model,
  longRunning,
  body,
}: {
  apiKeyId?: string | null;
  connectionId?: string | null;
  endpoint: string;
  model: string;
  longRunning: boolean;
  body: Record<string, unknown>;
}): Budgets | null {
  if (
    longRunning ||
    !CHAT_ENDPOINTS.has(endpoint) ||
    !MODELS.has(model) ||
    !connectionId ||
    connectionId !== process.env.OMNIROUTE_CHAT_FIRST_PROGRESS_RETRY_CONNECTION_ID ||
    !apiKeyId ||
    !process.env.OMNIROUTE_CHAT_FIRST_PROGRESS_RETRY_KEY_IDS?.split(",")
      .map((id) => id.trim())
      .includes(apiKeyId)
  ) {
    return null;
  }

  const reasoning = body.reasoning as { effort?: unknown; max_tokens?: unknown; exclude?: unknown };
  const thinking = body.thinking as { type?: unknown };
  const effort = body.reasoning_effort ?? reasoning?.effort;
  if (
    (effort != null && !["none", "minimal", "low", "medium"].includes(String(effort))) ||
    reasoning?.max_tokens != null ||
    reasoning?.exclude === true ||
    (thinking && thinking.type !== "disabled") ||
    body.service_tier === "flex" ||
    (Array.isArray(body.models) && body.models.length > 0) ||
    (Array.isArray(body.plugins) && body.plugins.length > 0)
  ) {
    return null;
  }

  const size = Buffer.byteLength(JSON.stringify(body));
  if (size > 240_000) return null;
  return {
    firstAttemptMs: size >= 40_000 || model === "openai/gpt-6.1-sol" ? 75_000 : 45_000,
    retryMs: RETRY_BUDGET_MS,
  };
}

function firstProgressError(code: string, status: number, message: string) {
  return Object.assign(new Error(message), {
    code,
    status,
    name: status === HTTP_STATUS.GATEWAY_TIMEOUT ? "TimeoutError" : "Error",
  });
}

export async function executeWithFirstProgressRetry<T extends { response: Response }>({
  budgets,
  signal,
  execute,
  onRetry,
}: {
  budgets: Budgets;
  signal: AbortSignal;
  execute: (
    signal: AbortSignal,
    awaitProgress: (dispatch: () => Promise<T>) => Promise<T>
  ) => Promise<T>;
  onRetry: (phase: "headers" | "stream") => void;
}): Promise<{ result: T; streamReady: boolean }> {
  let deadline = 0;
  let phase: "headers" | "stream" = "headers";

  async function attempt(isRetry: boolean) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const attemptSignal = AbortSignal.any([signal, controller.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let streamReady = false;
    const expire = () =>
      controller.abort(
        firstProgressError(
          "CHAT_FIRST_PROGRESS_TIMEOUT",
          HTTP_STATUS.GATEWAY_TIMEOUT,
          "The upstream chat stream did not start within its deadline."
        )
      );

    // A retry's queue wait is part of the shared budget. The first attempt starts
    // the budget only after OmniRoute admits it to the connection limiter.
    if (isRetry) {
      const remainingMs = deadline - performance.now();
      if (remainingMs <= 0) {
        expire();
        attemptSignal.throwIfAborted();
      }
      timer = setTimeout(expire, remainingMs);
    }

    try {
      const result = await execute(attemptSignal, async (dispatch) => {
        attemptSignal.throwIfAborted();
        if (!isRetry) {
          deadline = performance.now() + budgets.firstAttemptMs + budgets.retryMs;
          timer = setTimeout(expire, budgets.firstAttemptMs);
        }
        phase = "headers";
        const raw = await dispatch();
        attemptSignal.throwIfAborted();
        const contentType = raw.response.headers.get("content-type") ?? "";
        if (!raw.response.ok || !/^text\/event-stream(?:\s*;|$)/i.test(contentType)) return raw;

        phase = "stream";
        const readiness = await ensureStreamReadiness(raw.response, {
          timeoutMs: 0,
          signal: attemptSignal,
          requireProgress: true,
        });
        if (readiness.ok === false) {
          throw firstProgressError(
            "CHAT_FIRST_PROGRESS_EOF",
            HTTP_STATUS.BAD_GATEWAY,
            readiness.reason
          );
        }
        attemptSignal.throwIfAborted();
        streamReady = true;
        // Stop the deadline before passing the live stream to the normal pipeline.
        // The caller's abort signal remains linked to the upstream transport.
        clearTimeout(timer);
        return { ...raw, response: readiness.response };
      });
      return { result, streamReady };
    } catch (error) {
      signal.throwIfAborted();
      if (controller.signal.aborted) {
        if (isRetry) throw controller.signal.reason;
        return null;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  const first = await attempt(false);
  if (first) return first;

  signal.throwIfAborted();
  onRetry(phase);
  return (await attempt(true))!;
}
