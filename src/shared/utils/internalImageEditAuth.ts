import { createHash, timingSafeEqual } from "node:crypto";

export const IMAGE_EDIT_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const IMAGE_EDIT_MAX_REQUEST_BYTES = IMAGE_EDIT_MAX_FILE_BYTES + 16 * 1024;

export function hasInternalImageEditToken(headers: Headers): boolean {
  const expected = process.env.AI_GATEWAY_ADMISSION_INTERNAL_TOKEN;
  const supplied = headers.get("x-ai-gateway-admission-token");
  if (!expected || !supplied) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(expected), digest(supplied));
}

export function isInternalImageEditPath(path: string): boolean {
  return path === "/v1/images/edits" || path === "/api/v1/images/edits";
}
