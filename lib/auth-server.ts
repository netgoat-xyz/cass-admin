import { cookies } from "next/headers"
import { redirect } from "next/navigation"
import type { NextRequest } from "next/server"
import {
  CAS_SESSION_COOKIE,
  getCookieValue,
  readAdminCredentials,
  verifySessionToken,
  type SessionRecord,
} from "./auth-core"
import { getActiveSession } from "./session-store"

export {
  CAS_CSRF_COOKIE,
  CAS_SESSION_COOKIE,
  CSRF_COOKIE_MAX_AGE,
  SESSION_TTL_SECONDS,
  clearCookie,
  createSessionToken,
  csrfCookie,
  generateCsrfToken,
  isMutationMethod,
  readAdminCredentials,
  secureCompare,
  sessionCookie,
  verifyMutationRequest,
  verifySessionToken,
} from "./auth-core"
export type { AdminCredentials, SessionRecord } from "./auth-core"

function sessionTokenFromRequest(request: NextRequest): string | undefined {
  const fromCookies = request.cookies.get(CAS_SESSION_COOKIE)?.value
  if (fromCookies) return fromCookies
  return getCookieValue(request.headers.get("cookie"), CAS_SESSION_COOKIE)
}

/** Verify signature, expiry, and server-side revocation for a request. */
export async function getRequestSession(
  request: NextRequest,
): Promise<SessionRecord | null> {
  const credentials = readAdminCredentials()
  if (!credentials) return null
  const token = sessionTokenFromRequest(request)
  const verified = await verifySessionToken(
    token,
    credentials.username,
    credentials.password,
  )
  if (!verified) return null
  return getActiveSession(verified.id, verified.username)
}

/** Server-component guard for protected page layouts. */
export async function requirePageSession(): Promise<SessionRecord> {
  // Read cookies first so Next.js always treats the calling route as dynamic;
  // a credential check that redirects before any dynamic API is touched can be
  // baked into a static prerender at build time.
  const cookieStore = await cookies()
  const credentials = readAdminCredentials()
  if (!credentials) redirect("/login?error=unconfigured")
  const token = cookieStore.get(CAS_SESSION_COOKIE)?.value
  const verified = await verifySessionToken(
    token,
    credentials.username,
    credentials.password,
  )
  const active = verified
    ? getActiveSession(verified.id, verified.username)
    : null
  if (!active) redirect("/login")
  return active
}
