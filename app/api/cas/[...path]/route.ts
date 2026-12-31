import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import {
  getRequestSession,
  isMutationMethod,
  verifyMutationRequest,
} from "@/lib/auth-server"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

const UPSTREAM_TIMEOUT_MS = 10_000
const MAX_REQUEST_BYTES = 1 << 20
const MAX_RESPONSE_BYTES = 2 << 20
const MAX_SEARCH_LENGTH = 2048
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/
const SEGMENT_PATTERN = /^[A-Za-z0-9._~-]+$/

const STATIC_ROUTES: Record<string, ReadonlySet<string>> = {
  "/health": new Set(["GET"]),
  "/api/overview": new Set(["GET"]),
  "/api/cluster": new Set(["GET"]),
  "/api/instances": new Set(["GET"]),
  "/api/join-tokens": new Set(["GET", "POST"]),
  "/api/join": new Set(["POST"]),
  "/api/config": new Set(["GET", "PUT"]),
  "/api/deployments": new Set(["GET", "POST"]),
  "/api/audit": new Set(["GET"]),
}

function jsonError(
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
): NextResponse {
  return NextResponse.json(
    { error: message },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...(extraHeaders ?? {}),
      },
    },
  )
}

function safeSegment(segment: string | undefined): segment is string {
  return (
    typeof segment === "string" &&
    segment.length > 0 &&
    segment.length <= 128 &&
    SEGMENT_PATTERN.test(segment) &&
    segment !== "." &&
    segment !== ".."
  )
}

type RouteDecision =
  | { allowed: true; path: string }
  | { allowed: false; status: 404 | 405; path?: string }

/**
 * Explicit method/path allowlist for the CAS API proxy. Only the endpoints the
 * admin panel actually needs are reachable, and every segment is constrained
 * to a safe character set before constructing the upstream URL.
 */
function classifyRoute(method: string, segments: string[]): RouteDecision {
  if (segments.length === 0 || !segments.every(safeSegment)) {
    return { allowed: false, status: 404 }
  }
  const path = `/${segments.join("/")}`
  const staticMethods = STATIC_ROUTES[path]
  if (staticMethods) {
    return staticMethods.has(method)
      ? { allowed: true, path }
      : { allowed: false, status: 405, path }
  }
  if (segments.length === 3 && segments[0] === "api") {
    const [, collection, id] = segments
    if (collection === "instances" && id && ID_PATTERN.test(id)) {
      return method === "PATCH"
        ? { allowed: true, path }
        : { allowed: false, status: 405, path }
    }
    if (collection === "join-tokens" && id && ID_PATTERN.test(id)) {
      return method === "DELETE"
        ? { allowed: true, path }
        : { allowed: false, status: 405, path }
    }
  }
  return { allowed: false, status: 404 }
}

function parseCasBaseUrl(): URL {
  const raw = process.env.CAS_URL?.trim() || "http://127.0.0.1:8088"
  let base: URL
  try {
    base = new URL(raw)
  } catch {
    throw new Error("invalid CAS_URL")
  }
  if (
    (base.protocol !== "http:" && base.protocol !== "https:") ||
    base.username ||
    base.password ||
    base.hash
  ) {
    throw new Error("invalid CAS_URL")
  }
  return base
}

function buildUpstreamUrl(base: URL, path: string, search: string): URL {
  const url = new URL(base.toString())
  const basePath = url.pathname.replace(/\/+$/, "")
  url.pathname = `${basePath}${path}`
  url.search = search
  return url
}

async function readLimitedBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    output.set(chunk, offset)
    offset += chunk.byteLength
  }
  return output
}

function isTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  )
}

async function proxy(
  request: NextRequest,
  pathSegments: string[],
  method: string,
): Promise<NextResponse> {
  const session = await getRequestSession(request)
  if (!session) return jsonError(401, "Authentication required")

  const mutation = isMutationMethod(method)
  if (mutation) {
    if (!(await verifyMutationRequest(request))) {
      return jsonError(403, "Invalid request")
    }
    const contentType = request.headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase()
    if (method !== "DELETE" && contentType !== "application/json") {
      return jsonError(415, "Unsupported media type")
    }
    if (method === "DELETE" && contentType && contentType !== "application/json") {
      return jsonError(415, "Unsupported media type")
    }
  }

  const decision = classifyRoute(method, pathSegments)
  if (!decision.allowed) {
    if (decision.status === 405 && decision.path) {
      return jsonError(405, "Method not allowed")
    }
    return jsonError(404, "Not found")
  }

  const search = request.nextUrl.search
  if (search.length > MAX_SEARCH_LENGTH) {
    return jsonError(400, "Invalid request")
  }

  let body: string | undefined
  if (mutation) {
    const contentLength = request.headers.get("content-length")
    if (contentLength && Number(contentLength) > MAX_REQUEST_BYTES) {
      return jsonError(413, "Request too large")
    }
    try {
      body = await request.text()
    } catch {
      return jsonError(400, "Invalid request")
    }
    if (new TextEncoder().encode(body).byteLength > MAX_REQUEST_BYTES) {
      return jsonError(413, "Request too large")
    }
  }

  const upstreamHeaders = new Headers()
  upstreamHeaders.set("Accept", "application/json")
  if (mutation) upstreamHeaders.set("Content-Type", "application/json")

  const apiKey = process.env.CAS_API_KEY?.trim()
  if (apiKey) upstreamHeaders.set("Authorization", `Bearer ${apiKey}`)

  let upstream: Response
  try {
    const base = parseCasBaseUrl()
    const url = buildUpstreamUrl(base, decision.path, search)
    upstream = await fetch(url, {
      method,
      headers: upstreamHeaders,
      body: mutation ? body : undefined,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    })
  } catch (error) {
    // Never echo CAS_URL, upstream errors, or credentials to the client. Log
    // only a coarse error name for diagnostics.
    console.error(
      "[cas-proxy] upstream request failed:",
      error instanceof Error ? error.name : "unknown",
    )
    if (isTimeoutError(error)) {
      return jsonError(504, "CAS API request timed out")
    }
    return jsonError(502, "CAS API unavailable")
  }

  let rawBody: Uint8Array | null
  try {
    rawBody = await readLimitedBody(upstream, MAX_RESPONSE_BYTES)
  } catch (error) {
    console.error(
      "[cas-proxy] response read failed:",
      error instanceof Error ? error.name : "unknown",
    )
    return jsonError(502, "CAS API unavailable")
  }
  if (!rawBody) return jsonError(502, "CAS API response too large")

  const text = new TextDecoder().decode(rawBody)

  if (!upstream.ok) {
    if (upstream.status >= 400 && upstream.status < 500) {
      let message = "CAS request failed"
      try {
        const parsed: unknown = JSON.parse(text)
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          typeof (parsed as { error?: unknown }).error === "string"
        ) {
          message = (parsed as { error: string }).error.slice(0, 500)
        }
      } catch {
        // Use the generic message for non-JSON error responses.
      }
      const response = jsonError(upstream.status, message)
      return response
    }
    return jsonError(502, "CAS API error")
  }

  if (upstream.status === 204) {
    return new NextResponse(null, {
      status: 204,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  }
  return new NextResponse(text, {
    status: upstream.status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  })
}

type RouteContext = { params: Promise<{ path?: string[] }> }

async function handle(
  request: NextRequest,
  context: RouteContext,
  method: string,
) {
  const { path = [] } = await context.params
  return proxy(request, path, method)
}

export async function GET(request: NextRequest, context: RouteContext) {
  return handle(request, context, "GET")
}

export async function POST(request: NextRequest, context: RouteContext) {
  return handle(request, context, "POST")
}

export async function PUT(request: NextRequest, context: RouteContext) {
  return handle(request, context, "PUT")
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  return handle(request, context, "PATCH")
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  return handle(request, context, "DELETE")
}
