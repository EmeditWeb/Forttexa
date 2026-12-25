/**
 * Guard that ensures a request declares a JSON content type.
 */
export function requireJsonContentType(
  request: Request,
): { ok: true } | { ok: false; error: string } {
  const contentType = request.headers.get("content-type") ?? "";
  const normalized = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (normalized === "application/json" || normalized.endsWith("+json")) {
    return { ok: true };
  }
  return {
    ok: false,
    error: "Content-Type must be application/json.",
  };
}
