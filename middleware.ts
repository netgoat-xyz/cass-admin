import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import {
  CAS_CSRF_COOKIE,
  CAS_SESSION_COOKIE,
  csrfCookie,
  generateCsrfToken,
  isMutationMethod,
  isValidCsrfToken,
  readAdminCredentials,
  verifyMutationRequest,
  verifySessionToken,
} from "@/lib/auth-core"

const STATIC_PREFIX = "/_next/static/"
const PUBLIC_PATHS = new Map<string, string>([
  ["/login", "page"],
  ["/api/auth/login", "POST"],
  ["/api/auth/logout", "POST"],
  ["/api/auth/session", "GET"],
  ["/api/auth/csrf", "GET"],
])

function noStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "no-store")
  return response
}

function jsonError(
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
): NextResponse {
  const response = NextResponse.json(
    { error: message },
    { status, headers: extraHeaders },
  )
  return noStore(response)
}

/**
 * Canonicalize and reject suspicious path shapes before any allowlist match.
 * Encoded slashes, traversal segments, backslashes, and control bytes must
 * never be interpreted differently by middleware and route handlers.
 */
function safePathname(rawPathname: string): string | null {
  if (!rawPathname.startsWith("/") || rawPathname.startsWith("//")) return null
  if (rawPathname.length > 2048) return null
  if (rawPathname.includes("\\") || rawPathname.includes("%")) return null
  if (/[\u0000-\u001f\u007f]/.test(rawPathname)) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return null
  }
  if (decoded !== rawPathname) return null
  if (decoded.includes("//") || decoded.includes("\\")) return null
  const segments = decoded.split("/")
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return null
  }
  return decoded
}

function applyNoStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "no-store")
  return response
}

export async function middleware(request: NextRequest) {
  const rawPathname = request.nextUrl.pathname
  const pathname = safePathname(rawPathname)
  if (!pathname) {
    return jsonError(400, "Invalid request path")
  }

  // Next's hashed build assets are immutable and contain no application data.
  if (pathname.startsWith(STATIC_PREFIX)) {
    return NextResponse.next()
  }

  const method = request.method.toUpperCase()
  const mutation = isMutationMethod(method)

  // CSRF applies to every mutating request, including login and logout.
  if (mutation) {
    const valid = await verifyMutationRequest(request)
    if (!valid) return jsonError(403, "Invalid request")
  }

  const publicKind = PUBLIC_PATHS.get(pathname)
  const isPublic =
    pathname === "/favicon.ico" ||
    publicKind === "page" ||
    (typeof publicKind === "string" && publicKind === method)

  if (isPublic) {
    const response = NextResponse.next()
    if (
      !mutation &&
      pathname !== "/api/auth/csrf" &&
      !isValidCsrfToken(request.cookies.get(CAS_CSRF_COOKIE)?.value)
    ) {
      const cookie = csrfCookie(generateCsrfToken())
      response.cookies.set(cookie.name, cookie.value, cookie.options)
    }
    return applyNoStore(response)
  }

  const credentials = readAdminCredentials()
  if (!credentials) {
    if (pathname.startsWith("/api/")) {
      return jsonError(503, "Admin authentication is not configured.")
    }
    const response = new NextResponse(
      "Admin authentication is not configured.",
      { status: 503 },
    )
    return applyNoStore(response)
  }

  const sessionToken = request.cookies.get(CAS_SESSION_COOKIE)?.value
  const session = await verifySessionToken(
    sessionToken,
    credentials.username,
    credentials.password,
  )
  if (!session) {
    if (pathname.startsWith("/api/")) {
      return jsonError(401, "Authentication required")
    }
    if (mutation) return jsonError(401, "Authentication required")
    const loginUrl = request.nextUrl.clone()
    loginUrl.pathname = "/login"
    loginUrl.search = ""
    const response = NextResponse.redirect(loginUrl, { status: 307 })
    return applyNoStore(response)
  }

  const response = NextResponse.next()
  if (
    !mutation &&
    pathname !== "/api/auth/csrf" &&
    !isValidCsrfToken(request.cookies.get(CAS_CSRF_COOKIE)?.value)
  ) {
    const cookie = csrfCookie(generateCsrfToken())
    response.cookies.set(cookie.name, cookie.value, cookie.options)
  }
  return applyNoStore(response)
}

export const config = {
  // Cover every route; the handler's allowlist (not the matcher) decides what
  // may bypass authentication, closing matcher/static-path bypass gaps.
  matcher: ["/:path*"],
}
