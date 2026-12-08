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

/** Normalize the public usage and return the legacy cost fallback if estimated. */
export function applyClientUsage(response: ResponseLike, body: unknown, format: string) {
  if (!response) return null;
  if (response.usage) {
    response.usage = filterUsageForFormat(response.usage, format);
    return null;
  }

  const contentLength = JSON.stringify(response.choices?.[0]?.message?.content || "").length;
  const estimated = estimateClientUsage(body, contentLength, format);
  response.usage = filterUsageForFormat(estimated, format);
  return filterUsageForFormat(addBufferToUsage(estimated), format);
}
