import {
  addBufferToUsage,
  estimateClientUsage,
  filterUsageForFormat,
} from "../../utils/usageTracking.ts";

type ResponseLike =
  | {
      usage?: unknown;
      choices?: Array<{ message?: { content?: unknown } }>;
    }
  | null
  | undefined;

/** Normalize public usage and preserve the cost fallback when requested. */
export function applyClientUsage(
  response: ResponseLike,
  body: unknown,
  format: string,
  needsCostFallback: boolean
) {
  if (!response) return null;
  const usage =
    response.usage ??
    estimateClientUsage(
      body,
      JSON.stringify(response.choices?.[0]?.message?.content || "").length,
      format
    );
  response.usage = filterUsageForFormat(usage, format);
  return needsCostFallback ? filterUsageForFormat(addBufferToUsage(usage), format) : null;
}
