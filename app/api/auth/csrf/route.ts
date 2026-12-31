import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import {
  CAS_CSRF_COOKIE,
  csrfCookie,
  generateCsrfToken,
  isValidCsrfToken,
} from "@/lib/auth-core"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  const existing = request.cookies.get(CAS_CSRF_COOKIE)?.value
  const token = isValidCsrfToken(existing) ? (existing as string) : generateCsrfToken()
  const response = NextResponse.json({ csrfToken: token })
  response.headers.set("Cache-Control", "no-store")
  response.headers.set("X-Content-Type-Options", "nosniff")
  if (token !== existing) {
    const cookie = csrfCookie(token)
    response.cookies.set(cookie.name, cookie.value, cookie.options)
  }
  return response
}
