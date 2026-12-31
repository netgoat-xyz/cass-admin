const CSRF_COOKIE = "cas_admin_csrf"
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/

export function readCsrfCookie(): string | null {
  if (typeof document === "undefined") return null
  for (const part of document.cookie.split(";")) {
    const separator = part.indexOf("=")
    if (separator < 0) continue
    if (part.slice(0, separator).trim() !== CSRF_COOKIE) continue
    const value = decodeURIComponent(part.slice(separator + 1).trim())
    return TOKEN_PATTERN.test(value) ? value : null
  }
  return null
}

export async function ensureCsrfToken(): Promise<string | null> {
  const existing = readCsrfCookie()
  if (existing) return existing
  try {
    const response = await fetch("/api/auth/csrf", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    })
    if (!response.ok) return null
    const payload: unknown = await response.json()
    if (
      payload &&
      typeof payload === "object" &&
      typeof (payload as { csrfToken?: unknown }).csrfToken === "string" &&
      TOKEN_PATTERN.test((payload as { csrfToken: string }).csrfToken)
    ) {
      return (payload as { csrfToken: string }).csrfToken
    }
    return readCsrfCookie()
  } catch {
    return null
  }
}
