import type { SessionRecord } from "./auth-core"

/**
 * Process-local active-session registry.
 *
 * The signed cookie proves authenticity (and works in edge middleware); this
 * registry lets Node-side layouts and route handlers enforce server-side
 * revocation on logout. Stored on globalThis so every route bundle in the
 * standalone server shares one registry.
 */

const STORE_KEY = "__netgoat_cas_admin_sessions__"
const MAX_SESSIONS = 4096

type SessionMap = Map<string, SessionRecord>

function store(): SessionMap {
  const globalStore = globalThis as typeof globalThis & {
    [STORE_KEY]?: SessionMap
  }
  if (!globalStore[STORE_KEY]) {
    globalStore[STORE_KEY] = new Map()
  }
  return globalStore[STORE_KEY]
}

function pruneExpired(map: SessionMap): void {
  const now = Math.floor(Date.now() / 1000)
  for (const [id, record] of map) {
    if (record.expiresAt <= now) map.delete(id)
  }
}

export function registerSession(session: SessionRecord): void {
  const map = store()
  pruneExpired(map)
  if (map.size >= MAX_SESSIONS) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(session.id, session)
}

export function getActiveSession(
  id: string,
  username: string,
): SessionRecord | null {
  const map = store()
  const record = map.get(id)
  if (!record) return null
  const now = Math.floor(Date.now() / 1000)
  if (record.expiresAt <= now || record.username !== username) {
    map.delete(id)
    return null
  }
  return record
}

export function revokeSession(id: string): void {
  store().delete(id)
}
