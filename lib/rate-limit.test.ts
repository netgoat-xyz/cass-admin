import { beforeEach, describe, expect, test } from "bun:test"

import {
  LOGIN_LOCK_SECONDS,
  LOGIN_MAX_FAILURES,
  LOGIN_WINDOW_SECONDS,
  checkLoginAllowed,
  clearLoginFailures,
  clientKeyFromHeaders,
  loginBucketKeys,
  recordLoginFailure,
  resetLoginRateLimits,
} from "./rate-limit"

/**
 * A whole-second timestamp: the limiter floors nowMs to whole seconds, so all
 * time travel in this file advances in whole seconds.
 */
const T0 = 1_700_000_000_000

function headers(init: Record<string, string> = {}): Headers {
  return new Headers(init)
}

// The limiter state lives on globalThis, so every test starts from a clean
// store; no test may assume it was the first (or last) to run.
beforeEach(() => {
  resetLoginRateLimits()
})

describe("exported window and threshold constants", () => {
  test("LOGIN_WINDOW_SECONDS is a 15 minute window", () => {
    expect(LOGIN_WINDOW_SECONDS).toBe(15 * 60)
    expect(LOGIN_WINDOW_SECONDS).toBe(900)
  })

  test("LOGIN_MAX_FAILURES is five failed attempts", () => {
    expect(LOGIN_MAX_FAILURES).toBe(5)
  })

  test("LOGIN_LOCK_SECONDS is a 15 minute lock", () => {
    expect(LOGIN_LOCK_SECONDS).toBe(15 * 60)
    expect(LOGIN_LOCK_SECONDS).toBe(900)
  })
})

describe("loginBucketKeys", () => {
  test("prefixes the client key with ip: and the username with user:", () => {
    const keys = loginBucketKeys("203.0.113.7", "alice")
    expect(keys).toEqual(["ip:203.0.113.7", "user:alice"])
  })

  test("trims and lowercases the username", () => {
    const [, userKey] = loginBucketKeys("203.0.113.7", "  Bob.USER@Example.COM ")
    expect(userKey).toBe("user:bob.user@example.com")
  })

  test("leaves the client key verbatim, normalising only the username", () => {
    const [ipKey, userKey] = loginBucketKeys("  198.51.100.4  ", "  Alice  ")
    expect(ipKey).toBe("ip:  198.51.100.4  ")
    expect(userKey).toBe("user:alice")
  })

  test("truncates the normalised username to 128 characters", () => {
    const [, userKey] = loginBucketKeys("203.0.113.7", "X".repeat(200))
    expect(userKey).toBe(`user:${"x".repeat(128)}`)
    expect(userKey.length).toBe("user:".length + 128)
  })
})

describe("clientKeyFromHeaders", () => {
  test("takes the first entry of a multi-hop comma separated x-forwarded-for", () => {
    const key = clientKeyFromHeaders(
      headers({
        "x-forwarded-for": "203.0.113.7, 70.41.3.18, 150.172.238.178",
      }),
    )
    expect(key).toBe("203.0.113.7")
  })

  test("trims whitespace around the first x-forwarded-for entry", () => {
    const key = clientKeyFromHeaders(
      headers({ "x-forwarded-for": "   203.0.113.7   , 70.41.3.18" }),
    )
    expect(key).toBe("203.0.113.7")
  })

  test("prefers x-forwarded-for over x-real-ip", () => {
    const key = clientKeyFromHeaders(
      headers({
        "x-forwarded-for": "203.0.113.7",
        "x-real-ip": "198.51.100.9",
      }),
    )
    expect(key).toBe("203.0.113.7")
  })

  test("falls back to x-real-ip when x-forwarded-for is absent", () => {
    const key = clientKeyFromHeaders(headers({ "x-real-ip": "  198.51.100.9  " }))
    expect(key).toBe("198.51.100.9")
  })

  test("falls back to x-real-ip when the forwarded header has no first entry", () => {
    const key = clientKeyFromHeaders(
      headers({ "x-forwarded-for": "  ", "x-real-ip": "198.51.100.9" }),
    )
    expect(key).toBe("198.51.100.9")
  })

  test('reports "unknown" when no client addressing headers are present', () => {
    expect(clientKeyFromHeaders(headers())).toBe("unknown")
    expect(clientKeyFromHeaders(headers({ "x-forwarded-for": "" }))).toBe(
      "unknown",
    )
  })

  test("truncates the reported client key to 128 characters", () => {
    const key = clientKeyFromHeaders(headers({ "x-forwarded-for": "9".repeat(200) }))
    expect(key.length).toBe(128)
    expect(key).toBe("9".repeat(128))
  })
})

describe("checkLoginAllowed on an untouched store", () => {
  test("allows a client with no recorded failures and asks for no retry", () => {
    const result = checkLoginAllowed(["ip:203.0.113.7", "user:alice"], T0)
    expect(result).toEqual({ allowed: true, retryAfterSeconds: 0 })
  })

  test("is read-only: repeated checks never lock the bucket", () => {
    for (let i = 0; i < 10; i += 1) {
      expect(checkLoginAllowed(["ip:203.0.113.7", "user:alice"], T0)).toEqual({
        allowed: true,
        retryAfterSeconds: 0,
      })
    }
  })
})

describe("the five-failures-in-fifteen-minutes lock contract", () => {
  const keys = ["ip:203.0.113.7", "user:alice"]

  test("four failed attempts do not lock the bucket", () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i += 1) {
      recordLoginFailure(keys, T0)
    }
    expect(checkLoginAllowed(keys, T0)).toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    })
  })

  test("the fifth failed attempt locks the bucket for exactly 15 minutes", () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(keys, T0)
    }
    expect(checkLoginAllowed(keys, T0)).toEqual({
      allowed: false,
      retryAfterSeconds: LOGIN_LOCK_SECONDS,
    })
    expect(checkLoginAllowed(keys, T0).retryAfterSeconds).toBe(900)
  })

  test("counts the retry down while the lock is running", () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(keys, T0)
    }
    expect(checkLoginAllowed(keys, T0 + 1_000)).toEqual({
      allowed: false,
      retryAfterSeconds: 899,
    })
    expect(checkLoginAllowed(keys, T0 + 600_000)).toEqual({
      allowed: false,
      retryAfterSeconds: 300,
    })
    expect(checkLoginAllowed(keys, T0 + 899_000)).toEqual({
      allowed: false,
      retryAfterSeconds: 1,
    })
  })

  test("releases the bucket once the 15 minute lock has elapsed", () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(keys, T0)
    }
    expect(checkLoginAllowed(keys, T0 + LOGIN_LOCK_SECONDS * 1_000)).toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    })
  })

  test("failures older than the 15 minute window do not accumulate", () => {
    // Four failures that fall out of the window ...
    for (let i = 0; i < 4; i += 1) recordLoginFailure(keys, T0)
    // ... plus one much later attempt: the stale four are forgotten.
    recordLoginFailure(keys, T0 + 901_000)
    expect(checkLoginAllowed(keys, T0 + 901_000)).toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    })
  })

  test("failures spread across the window do accumulate to a lock", () => {
    for (let i = 0; i < 3; i += 1) recordLoginFailure(keys, T0)
    recordLoginFailure(keys, T0 + 890_000)
    expect(checkLoginAllowed(keys, T0 + 890_000).allowed).toBe(true)
    recordLoginFailure(keys, T0 + 890_000)
    expect(checkLoginAllowed(keys, T0 + 890_000)).toEqual({
      allowed: false,
      retryAfterSeconds: LOGIN_LOCK_SECONDS,
    })
  })
})

describe("per-client and per-account buckets", () => {
  test("locking a client locks both its ip: and user: bucket", () => {
    const keys = loginBucketKeys("203.0.113.7", "alice")
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(keys, T0)
    }
    expect(checkLoginAllowed(["ip:203.0.113.7"], T0).allowed).toBe(false)
    expect(checkLoginAllowed(["user:alice"], T0).allowed).toBe(false)
  })

  test("rotating the spoofed client IP cannot bypass the per-account limit", () => {
    const username = "victim"
    const rotatingIps = [
      "203.0.113.1",
      "203.0.113.2",
      "203.0.113.3",
      "203.0.113.4",
      "203.0.113.5",
    ]
    // Attacker varies the IP header on every single attempt.
    for (const ip of rotatingIps) {
      recordLoginFailure(loginBucketKeys(ip, username), T0)
    }
    // A brand new, never-seen client IP is still locked out for the account.
    expect(
      checkLoginAllowed(loginBucketKeys("198.51.100.77", username), T0),
    ).toEqual({
      allowed: false,
      retryAfterSeconds: LOGIN_LOCK_SECONDS,
    })
  })

  test("a per-IP lock still refuses a different account on the same client", () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(loginBucketKeys("203.0.113.7", "alice"), T0)
    }
    expect(
      checkLoginAllowed(loginBucketKeys("203.0.113.7", "bob"), T0).allowed,
    ).toBe(false)
  })

  test("failures for one account do not lock another account on another IP", () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(loginBucketKeys("203.0.113.7", "alice"), T0)
    }
    expect(
      checkLoginAllowed(loginBucketKeys("198.51.100.4", "bob"), T0),
    ).toEqual({ allowed: true, retryAfterSeconds: 0 })
  })

  test("retryAfterSeconds is the maximum across the supplied keys", () => {
    // Client bucket locked at T0, account bucket locked later at T0 + 300s.
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(["ip:203.0.113.7"], T0)
    }
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(["user:alice"], T0 + 300_000)
    }
    // At T0 + 400s: ip lock has 500s left, account lock has 800s left.
    expect(checkLoginAllowed(["ip:203.0.113.7"], T0 + 400_000).retryAfterSeconds).toBe(500)
    expect(checkLoginAllowed(["user:alice"], T0 + 400_000).retryAfterSeconds).toBe(800)
    expect(
      checkLoginAllowed(["ip:203.0.113.7", "user:alice"], T0 + 400_000),
    ).toEqual({ allowed: false, retryAfterSeconds: 800 })
    // Order of the keys must not change the answer.
    expect(
      checkLoginAllowed(["user:alice", "ip:203.0.113.7"], T0 + 400_000),
    ).toEqual({ allowed: false, retryAfterSeconds: 800 })
  })
})

describe("clearLoginFailures and resetLoginRateLimits", () => {
  const keys = ["ip:203.0.113.7", "user:alice"]

  test("clearLoginFailures releases a locked bucket", () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(keys, T0)
    }
    expect(checkLoginAllowed(keys, T0).allowed).toBe(false)
    clearLoginFailures(keys)
    expect(checkLoginAllowed(keys, T0)).toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    })
  })

  test("clearLoginFailures only clears the keys it is given", () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(loginBucketKeys("203.0.113.7", "alice"), T0)
    }
    clearLoginFailures(["user:alice"])
    expect(checkLoginAllowed(["user:alice"], T0).allowed).toBe(true)
    expect(checkLoginAllowed(["ip:203.0.113.7"], T0).allowed).toBe(false)
  })

  test("resetLoginRateLimits clears every tracked bucket", () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i += 1) {
      recordLoginFailure(loginBucketKeys("203.0.113.7", "alice"), T0)
      recordLoginFailure(loginBucketKeys("198.51.100.4", "bob"), T0)
    }
    expect(
      checkLoginAllowed(loginBucketKeys("203.0.113.7", "alice"), T0).allowed,
    ).toBe(false)
    expect(
      checkLoginAllowed(loginBucketKeys("198.51.100.4", "bob"), T0).allowed,
    ).toBe(false)

    resetLoginRateLimits()

    expect(
      checkLoginAllowed(loginBucketKeys("203.0.113.7", "alice"), T0),
    ).toEqual({ allowed: true, retryAfterSeconds: 0 })
    expect(
      checkLoginAllowed(loginBucketKeys("198.51.100.4", "bob"), T0),
    ).toEqual({ allowed: true, retryAfterSeconds: 0 })
  })
})
