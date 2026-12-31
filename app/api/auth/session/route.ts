import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { getRequestSession } from "@/lib/auth-server"

export const dynamic = "force-dynamic"

export async function GET(request: NextRequest) {
  const session = await getRequestSession(request)
  if (!session) {
    return NextResponse.json(
      { authenticated: false },
      {
        status: 401,
        headers: {
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      },
    )
  }
  return NextResponse.json(
    {
      authenticated: true,
      username: session.username,
      expiresAt: new Date(session.expiresAt * 1000).toISOString(),
    },
    {
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  )
}
