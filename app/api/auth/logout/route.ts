import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import {
  CAS_CSRF_COOKIE,
  CAS_SESSION_COOKIE,
  clearCookie,
  getRequestSession,
  verifyMutationRequest,
} from "@/lib/auth-server"
import { revokeSession } from "@/lib/session-store"

export async function POST(request: NextRequest) {
  if (!(await verifyMutationRequest(request))) {
    return NextResponse.json(
      { error: "Invalid request" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    )
  }

  // Revoke the live session if present. Even if the cookie is already stale,
  // always clear both cookies on the response.
  try {
    const session = await getRequestSession(request)
    if (session) revokeSession(session.id)
  } catch {
    // Clearing cookies below still signs the browser out.
  }

  const response = NextResponse.json({ ok: true })
  response.headers.set("Cache-Control", "no-store")
  response.headers.set("X-Content-Type-Options", "nosniff")
  const sessionClear = clearCookie(CAS_SESSION_COOKIE, true)
  const csrfClear = clearCookie(CAS_CSRF_COOKIE, false)
  response.cookies.set(
    sessionClear.name,
    sessionClear.value,
    sessionClear.options,
  )
  response.cookies.set(csrfClear.name, csrfClear.value, csrfClear.options)
  return response
}
