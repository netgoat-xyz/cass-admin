import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import {
  createSessionToken,
  csrfCookie,
  generateCsrfToken,
  readAdminCredentials,
  secureCompare,
  sessionCookie,
  verifyMutationRequest,
} from "@/lib/auth-server"
import { registerSession } from "@/lib/session-store"
import {
  checkLoginAllowed,
  clearLoginFailures,
  clientKeyFromHeaders,
  loginBucketKeys,
  recordLoginFailure,
} from "@/lib/rate-limit"

const MAX_BODY_BYTES = 4096

function noStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "no-store")
  response.headers.set("X-Content-Type-Options", "nosniff")
  return response
}

function errorResponse(
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
): NextResponse {
  return noStore(
    NextResponse.json({ error: message }, { status, headers: extraHeaders }),
  )
}

async function readCredentials(
  request: NextRequest,
): Promise<{ username: string; password: string } | null> {
  const contentType = request.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase()
  if (contentType !== "application/json") return null
  const contentLength = request.headers.get("content-length")
  if (contentLength && Number(contentLength) > MAX_BODY_BYTES) return null
  let text: string
  try {
    text = await request.text()
  } catch {
    return null
  }
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return null
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null
  const { username, password } = body as Record<string, unknown>
  if (typeof username !== "string" || typeof password !== "string") return null
  if (
    username.length === 0 ||
    username.length > 256 ||
    password.length === 0 ||
    password.length > 1024
  ) {
    return null
  }
  return { username, password }
}

export async function POST(request: NextRequest) {
  if (!(await verifyMutationRequest(request))) {
    return errorResponse(403, "Invalid request")
  }
  const credentials = readAdminCredentials()
  if (!credentials) {
    return errorResponse(503, "Admin authentication is not configured.")
  }

  const incoming = await readCredentials(request)
  if (!incoming) return errorResponse(400, "Invalid request")

  const keys = loginBucketKeys(
    clientKeyFromHeaders(request.headers),
    incoming.username,
  )
  const limit = checkLoginAllowed(keys)
  if (!limit.allowed) {
    return errorResponse(429, "Too many failed attempts. Try again later.", {
      "Retry-After": String(limit.retryAfterSeconds),
    })
  }

  const [userOk, passOk] = await Promise.all([
    secureCompare(incoming.username, credentials.username),
    secureCompare(incoming.password, credentials.password),
  ])
  if (!userOk || !passOk) {
    recordLoginFailure(keys)
    return errorResponse(401, "Invalid username or password")
  }

  clearLoginFailures(keys)
  const { token, session } = await createSessionToken(
    credentials.username,
    credentials.password,
  )
  registerSession(session)

  const csrf = csrfCookie(generateCsrfToken())
  const cookie = sessionCookie(token)
  const response = NextResponse.json({
    authenticated: true,
    username: session.username,
    expiresAt: new Date(session.expiresAt * 1000).toISOString(),
  })
  response.cookies.set(cookie.name, cookie.value, cookie.options)
  response.cookies.set(csrf.name, csrf.value, csrf.options)
  return noStore(response)
}
