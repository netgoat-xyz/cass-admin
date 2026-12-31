import { expect, test } from "bun:test"
import type { SessionRecord } from "./auth-core"
import {
  getActiveSession,
  registerSession,
  revokeSession,
} from "./session-store"

const HOUR_SECONDS = 3600

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

let usernameCounter = 0

/**
 * The registry has no reset hook and lives on globalThis, so every test must
 * own unique ids and usernames. Nothing here may assume an empty store or a
 * particular iteration order.
 */
function uniqueUsername(label: string): string {
  usernameCounter += 1
  return `${label}-${crypto.randomUUID()}-${usernameCounter}`
}

function sessionFor(username: string): SessionRecord {
  const now = nowSeconds()
  return {
    id: crypto.randomUUID(),
    username,
    createdAt: now,
    expiresAt: now + 2 * HOUR_SECONDS,
  }
}

test("registerSession then getActiveSession returns the registered record", () => {
  const session = sessionFor(uniqueUsername("register"))
  registerSession(session)

  const active = getActiveSession(session.id, session.username)

  expect(active).not.toBeNull()
  expect(active).toEqual({
    id: session.id,
    username: session.username,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
  })
})

test("getActiveSession returns null for an id that was never registered", () => {
  expect(getActiveSession(crypto.randomUUID(), uniqueUsername("unknown"))).toBeNull()
})

test("revokeSession revokes the session: the record is no longer returned", () => {
  const username = uniqueUsername("revoke")
  const session = sessionFor(username)
  registerSession(session)

  // Sanity check so the assertion below cannot pass vacuously.
  expect(getActiveSession(session.id, username)).not.toBeNull()

  revokeSession(session.id)

  expect(getActiveSession(session.id, username)).toBeNull()
})

test("revokeSession only revokes the targeted session", () => {
  const username = uniqueUsername("revoke-isolated")
  const first = sessionFor(username)
  const second = sessionFor(username)
  registerSession(first)
  registerSession(second)

  revokeSession(first.id)

  expect(getActiveSession(first.id, username)).toBeNull()
  expect(getActiveSession(second.id, username)).toEqual(second)
})

test("revokeSession on an unknown id is a no-op and leaves other sessions intact", () => {
  const username = uniqueUsername("revoke-unknown")
  const session = sessionFor(username)
  registerSession(session)

  expect(() => revokeSession(crypto.randomUUID())).not.toThrow()

  expect(getActiveSession(session.id, username)).toEqual(session)
})

test("a session with expiresAt one second in the past is not returned", () => {
  const username = uniqueUsername("expired-past")
  const session: SessionRecord = {
    ...sessionFor(username),
    expiresAt: nowSeconds() - 1,
  }
  registerSession(session)

  expect(getActiveSession(session.id, username)).toBeNull()
})

test("a session with expiresAt exactly now is already expired (boundary: expiresAt <= now)", () => {
  const username = uniqueUsername("expired-boundary")
  const session: SessionRecord = {
    ...sessionFor(username),
    expiresAt: nowSeconds(),
  }
  registerSession(session)

  expect(getActiveSession(session.id, username)).toBeNull()
})

test("a session expiring two hours in the future is still returned", () => {
  const username = uniqueUsername("live")
  const session: SessionRecord = {
    ...sessionFor(username),
    expiresAt: nowSeconds() + 2 * HOUR_SECONDS,
  }
  registerSession(session)

  expect(getActiveSession(session.id, username)).toEqual(session)
})

test("a session is bound to its username: another user cannot use it", () => {
  const owner = uniqueUsername("owner")
  const intruder = uniqueUsername("intruder")
  const session = sessionFor(owner)
  registerSession(session)

  expect(getActiveSession(session.id, intruder)).toBeNull()
})

test("a username mismatch destroys the record, so even the rightful owner's next lookup fails", () => {
  const owner = uniqueUsername("owner-destroy")
  const intruder = uniqueUsername("intruder-destroy")
  const session = sessionFor(owner)
  registerSession(session)

  expect(getActiveSession(session.id, intruder)).toBeNull()
  // The mismatch deleted the record: this is deliberate, security-motivated
  // behavior, not a bug. The owner's session is gone too.
  expect(getActiveSession(session.id, owner)).toBeNull()
})

test("re-registering the same id with a newer record replaces the old one", () => {
  const username = uniqueUsername("replace")
  const id = crypto.randomUUID()
  const now = nowSeconds()
  const original: SessionRecord = {
    id,
    username,
    createdAt: now,
    expiresAt: now + HOUR_SECONDS,
  }
  const replacement: SessionRecord = {
    id,
    username,
    createdAt: now + 60,
    expiresAt: now + 2 * HOUR_SECONDS,
  }

  registerSession(original)
  expect(getActiveSession(id, username)).toEqual(original)

  registerSession(replacement)
  expect(getActiveSession(id, username)).toEqual(replacement)
})

test("registering a new session does not disturb previously registered sessions", () => {
  const username = uniqueUsername("coexist")
  const first = sessionFor(username)
  const second = sessionFor(username)

  registerSession(first)
  registerSession(second)

  expect(getActiveSession(first.id, username)).toEqual(first)
  expect(getActiveSession(second.id, username)).toEqual(second)
})
