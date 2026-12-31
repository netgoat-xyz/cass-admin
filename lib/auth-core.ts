/**
 * Edge-compatible authentication and CSRF primitives for the CAS admin panel.
 *
 * Sessions are stateless, HMAC-signed tokens carrying a random session id and
 * an expiry. The signing key is derived from the operator credentials, so
 * rotating the password invalidates every outstanding session. Node-side
 * routes/layouts additionally check the server-side session registry so that
 * logout revokes tokens immediately.
 */

export const CAS_SESSION_COOKIE = "cas_admin_session"
export const CAS_CSRF_COOKIE = "cas_admin_csrf"
export const SESSION_TTL_SECONDS = 8 * 60 * 60
export const CSRF_COOKIE_MAX_AGE = 24 * 60 * 60

const MAX_SESSION_TOKEN_LENGTH = 2048
const MAX_SESSION_LIFETIME_SECONDS = 24 * 60 * 60
const MAX_CLOCK_SKEW_SECONDS = 300
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const CSRF_HEADER = "x-csrf-token"

export interface AdminCredentials {
  username: string
  password: string
}

export interface SessionRecord {
  id: string
  username: string
  createdAt: number
  expiresAt: number
}

export interface CookieDescriptor {
  name: string
  value: string
  options: {
    httpOnly: boolean
    secure: boolean
    sameSite: "strict"
    path: string
    maxAge: number
    expires?: Date
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export function readAdminCredentials(): AdminCredentials | null {
  const username = process.env.CAS_ADMIN_USERNAME
  const password = process.env.CAS_ADMIN_PASSWORD
  if (typeof username !== "string" || typeof password !== "string") return null
  if (username.trim().length === 0 || password.trim().length === 0) return null
  return { username, password }
}

function bytesToBase64Url(bytes: Uint8Array<ArrayBuffer>): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0)
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")
}

function base64UrlToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null
  const remainder = value.length % 4
  if (remainder === 1) return null
  const padded =
    value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - remainder) % 4)
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    return null
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function timingSafeEqualBytes(
  a: Uint8Array<ArrayBuffer>,
  b: Uint8Array<ArrayBuffer>,
): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  }
  return diff === 0
}

async function sha256(value: string): Promise<Uint8Array<ArrayBuffer>> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value))
  return new Uint8Array(digest)
}

/**
 * Constant-time string comparison via fixed-length SHA-256 digests. Hashing
 * both inputs first avoids leaking length or prefix information through timing.
 */
export async function secureCompare(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256(a), sha256(b)])
  return timingSafeEqualBytes(left, right)
}

async function importSessionKey(
  username: string,
  password: string,
): Promise<CryptoKey> {
  const material = await sha256(
    `netgoat-cas-admin-session-v1\u0000${username}\u0000${password}`,
  )
  return crypto.subtle.importKey(
    "raw",
    material,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  )
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return bytesToBase64Url(bytes)
}

export function generateCsrfToken(): string {
  return randomBase64Url(32)
}

export function isValidCsrfToken(value: string | null | undefined): boolean {
  return typeof value === "string" && TOKEN_PATTERN.test(value)
}

export async function createSessionToken(
  username: string,
  password: string,
  ttlSeconds: number = SESSION_TTL_SECONDS,
): Promise<{ token: string; session: SessionRecord }> {
  const boundedTtl = Math.max(
    60,
    Math.min(Math.floor(ttlSeconds), MAX_SESSION_LIFETIME_SECONDS),
  )
  const now = Math.floor(Date.now() / 1000)
  const session: SessionRecord = {
    id: randomBase64Url(32),
    username,
    createdAt: now,
    expiresAt: now + boundedTtl,
  }
  const payload = bytesToBase64Url(
    encoder.encode(
      JSON.stringify({
        sid: session.id,
        sub: session.username,
        iat: session.createdAt,
        exp: session.expiresAt,
      }),
    ),
  )
  const key = await importSessionKey(username, password)
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(payload),
  )
  return {
    token: `${payload}.${bytesToBase64Url(new Uint8Array(signature))}`,
    session,
  }
}

export async function verifySessionToken(
  token: string | null | undefined,
  expectedUsername: string,
  password: string,
): Promise<SessionRecord | null> {
  if (!token || token.length > MAX_SESSION_TOKEN_LENGTH) return null
  const dot = token.indexOf(".")
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null
  const payloadPart = token.slice(0, dot)
  const signaturePart = token.slice(dot + 1)
  if (!payloadPart || !signaturePart) return null
  const signature = base64UrlToBytes(signaturePart)
  if (!signature || signature.length !== 32) return null

  let valid = false
  try {
    const key = await importSessionKey(expectedUsername, password)
    valid = await crypto.subtle.verify(
      "HMAC",
      key,
      signature,
      encoder.encode(payloadPart),
    )
  } catch {
    return null
  }
  if (!valid) return null

  const payloadBytes = base64UrlToBytes(payloadPart)
  if (!payloadBytes) return null
  let payload: unknown
  try {
    payload = JSON.parse(decoder.decode(payloadBytes))
  } catch {
    return null
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null
  }
  const { sid, sub, iat, exp } = payload as Record<string, unknown>
  if (typeof sid !== "string" || !TOKEN_PATTERN.test(sid)) return null
  if (typeof sub !== "string") return null
  if (!(await secureCompare(sub, expectedUsername))) return null
  if (
    typeof iat !== "number" ||
    typeof exp !== "number" ||
    !Number.isInteger(iat) ||
    !Number.isInteger(exp)
  ) {
    return null
  }
  const now = Math.floor(Date.now() / 1000)
  if (exp <= now) return null
  if (iat > now + MAX_CLOCK_SKEW_SECONDS) return null
  if (exp - iat > MAX_SESSION_LIFETIME_SECONDS) return null
  return { id: sid, username: sub, createdAt: iat, expiresAt: exp }
}

export function getCookieValue(
  cookieHeader: string | null | undefined,
  name: string,
): string | undefined {
  if (!cookieHeader) return undefined
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=")
    if (separator < 0) continue
    if (part.slice(0, separator).trim() !== name) continue
    const raw = part.slice(separator + 1).trim()
    try {
      return decodeURIComponent(raw)
    } catch {
      return undefined
    }
  }
  return undefined
}

export function isMutationMethod(method: string): boolean {
  const normalized = method.toUpperCase()
  return normalized !== "GET" && normalized !== "HEAD" && normalized !== "OPTIONS"
}

export function sessionCookie(
  token: string,
  maxAgeSeconds: number = SESSION_TTL_SECONDS,
): CookieDescriptor {
  return {
    name: CAS_SESSION_COOKIE,
    value: token,
    options: {
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      path: "/",
      maxAge: maxAgeSeconds,
    },
  }
}

export function csrfCookie(
  token: string,
  maxAgeSeconds: number = CSRF_COOKIE_MAX_AGE,
): CookieDescriptor {
  return {
    name: CAS_CSRF_COOKIE,
    value: token,
    options: {
      httpOnly: false,
      secure: true,
      sameSite: "strict",
      path: "/",
      maxAge: maxAgeSeconds,
    },
  }
}

export function clearCookie(name: string, httpOnly: boolean): CookieDescriptor {
  return {
    name,
    value: "",
    options: {
      httpOnly,
      secure: true,
      sameSite: "strict",
      path: "/",
      maxAge: 0,
      expires: new Date(0),
    },
  }
}

/**
 * Double-submit CSRF check: the token in the request header must match the
 * token in the cookie, and both must have the expected random-token shape.
 */
export async function verifyCsrfToken(request: {
  headers: Headers
}): Promise<boolean> {
  const headerToken = request.headers.get(CSRF_HEADER)?.trim() ?? ""
  const cookieToken = getCookieValue(
    request.headers.get("cookie"),
    CAS_CSRF_COOKIE,
  )
  if (!isValidCsrfToken(headerToken) || !isValidCsrfToken(cookieToken)) {
    return false
  }
  return secureCompare(headerToken, cookieToken as string)
}

/**
 * Same-origin validation using Forwarded/Host and Fetch Metadata headers.
 */
export function verifySameOrigin(request: {
  headers: Headers
  nextUrl: URL
}): boolean {
  const fetchSite = request.headers.get("sec-fetch-site")
  if (fetchSite && fetchSite !== "same-origin") return false

  const origin = request.headers.get("origin")
  if (!origin) return true
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.origin === "null") return false

  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim()
  const host =
    forwardedHost || request.headers.get("host") || request.nextUrl.host
  const protocol = (
    forwardedProto || request.nextUrl.protocol.replace(/:$/, "")
  ).toLowerCase()
  if (!host) return false
  return (
    parsed.protocol === `${protocol}:` &&
    parsed.host.toLowerCase() === host.toLowerCase()
  )
}

export async function verifyMutationRequest(request: {
  headers: Headers
  nextUrl: URL
}): Promise<boolean> {
  if (!verifySameOrigin(request)) return false
  return verifyCsrfToken(request)
}
