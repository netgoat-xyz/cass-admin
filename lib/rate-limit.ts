/**
 * In-memory login brute-force limiter with per-client and per-account buckets.
 *
 * Five failed attempts in a 15-minute window lock that bucket for 15 minutes.
 * The per-account bucket ensures an attacker cannot bypass the limit by
 * rotating spoofed client IP headers.
 */

export const LOGIN_WINDOW_SECONDS = 15 * 60
export const LOGIN_MAX_FAILURES = 5
export const LOGIN_LOCK_SECONDS = 15 * 60
const MAX_TRACKED_KEYS = 4096

interface FailureBucket {
  failures: number[]
  lockedUntil: number
}

const STORE_KEY = "__netgoat_cas_admin_login_limits__"

type LimiterMap = Map<string, FailureBucket>

function limiterStore(): LimiterMap {
  const globalStore = globalThis as typeof globalThis & {
    [STORE_KEY]?: LimiterMap
  }
  if (!globalStore[STORE_KEY]) {
    globalStore[STORE_KEY] = new Map()
  }
  return globalStore[STORE_KEY]
}

function prune(map: LimiterMap, now: number): void {
  const cutoff = now - LOGIN_WINDOW_SECONDS
  for (const [key, bucket] of map) {
    bucket.failures = bucket.failures.filter((t) => t > cutoff)
    if (bucket.failures.length === 0 && bucket.lockedUntil <= now) {
      map.delete(key)
    }
  }
  while (map.size >= MAX_TRACKED_KEYS) {
    const first = map.keys().next().value
    if (first === undefined) break
    map.delete(first)
  }
}

export function clientKeyFromHeaders(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for")?.split(",")[0]?.trim()
  const realIp = headers.get("x-real-ip")?.trim()
  const candidate = forwarded || realIp || "unknown"
  return candidate.slice(0, 128)
}

export function loginBucketKeys(
  clientKey: string,
  username: string,
): [string, string] {
  return [
    `ip:${clientKey}`,
    `user:${username.trim().toLowerCase().slice(0, 128)}`,
  ]
}

export function checkLoginAllowed(
  keys: string[],
  nowMs: number = Date.now(),
): { allowed: boolean; retryAfterSeconds: number } {
  const map = limiterStore()
  const now = Math.floor(nowMs / 1000)
  prune(map, now)
  let retryAfter = 0
  for (const key of keys) {
    const bucket = map.get(key)
    if (!bucket) continue
    if (bucket.lockedUntil > now) {
      retryAfter = Math.max(retryAfter, bucket.lockedUntil - now)
    } else if (bucket.lockedUntil > 0) {
      bucket.lockedUntil = 0
    }
  }
  return { allowed: retryAfter === 0, retryAfterSeconds: retryAfter }
}

export function recordLoginFailure(
  keys: string[],
  nowMs: number = Date.now(),
): void {
  const map = limiterStore()
  const now = Math.floor(nowMs / 1000)
  prune(map, now)
  const cutoff = now - LOGIN_WINDOW_SECONDS
  for (const key of keys) {
    const bucket = map.get(key) ?? { failures: [], lockedUntil: 0 }
    bucket.failures = bucket.failures.filter((t) => t > cutoff)
    bucket.failures.push(now)
    if (bucket.failures.length >= LOGIN_MAX_FAILURES) {
      bucket.lockedUntil = now + LOGIN_LOCK_SECONDS
      bucket.failures = []
    }
    map.set(key, bucket)
  }
}

export function clearLoginFailures(keys: string[]): void {
  const map = limiterStore()
  for (const key of keys) map.delete(key)
}

export function resetLoginRateLimits(): void {
  limiterStore().clear()
}
