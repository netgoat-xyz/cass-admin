<p align="center">
  <img src="./readme_asset/banner.png" alt="Project banner" width="100%" />
</p>

<p align="center">
  <strong>The Open Home For You’re Sites | In Open Source We Trust</strong>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#getting-started">Getting Started</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#contributing">Contributing</a>
</p>

<p align="center">
  <a href="https://github.com/netgoat-xyz/netgoat">
    <img src="https://img.shields.io/github/stars/netgoat-xyz/netgoat?style=flat-square&color=292D32" />
  </a>
  <a href="https://github.com/netgoat-xyz/netgoat/blob/main/LICENSE">
    <img src="https://img.shields.io/github/license/netgoat-xyz/netgoat?style=flat-square&color=292D32" />
  </a>
</p>

The NetGoat CAS Admin is the Next.js operator panel for the Central
Administrative Service API. It provides overview counts, the instance join
workflow, join tokens, registered instances, deployment records, UI-managed
config, and the audit log. The panel keeps `CAS_API_KEY` server-side and exposes
only server-side routes to the browser, so a valid panel login is equivalent to
holding the CAS API key.

## Features

- **Full CAS operator workflow.** Mint one-time join tokens, copy join commands,
  register instances, update instance names/endpoints, edit CAS config, and
  review queued deployments and audit entries.
- **Fail-closed authentication.** The panel has no default credentials. Until
  both `CAS_ADMIN_USERNAME` and `CAS_ADMIN_PASSWORD` are set, pages return
  `503` and API routes return JSON `503`.
- **Stateless sessions with revocation.** HMAC-SHA256 session cookies
  (`HttpOnly`, `Secure`, `SameSite=Strict`, 8-hour TTL) are backed by an
  in-memory session registry so logout revokes immediately; rotating the admin
  password invalidates every outstanding session.
- **CSRF and same-origin checks.** A double-submit CSRF cookie plus the
  `x-csrf-token` header protects every mutating request, including login and
  logout.
- **Login rate limiting.** Five failed attempts in 15 minutes lock that client
  bucket for 15 minutes with `429` and `Retry-After`.
- **Allowlisted CAS proxy.** The browser only talks to `/api/cas/*`; paths,
  methods, and dynamic IDs are allowlisted, `CAS_API_KEY` is attached
  server-side, bodies/timeouts are bounded, and upstream errors are mapped
  safely.
- **Hardened Next.js configuration.** Strict CSP, HSTS, `nosniff`, framing
  denied, `no-store` responses, and request path validation.
- **Standalone container image.** Multi-stage build from the repository root
  with shared design-system packages, running on distroless Node 26 non-root.

## Architecture

### Data flow

```text
Browser ──▶ middleware.ts ──▶ Next.js pages / auth routes / /api/cas/*
                                      │
                                      │ server-side allowlisted proxy
                                      │ Authorization: Bearer CAS_API_KEY
                                      ▼
                                   cas-api :8088
```

The browser never talks to `cas-api` directly. The panel holds the API key
server-side; reaching it with a valid login is therefore equivalent to holding
the CAS API key.

### Middleware behavior

`middleware.ts` runs on every request:

- Rejects unsafe paths with `400 Invalid request path`. A path must start with
  `/`, must not begin with `//`, must be at most 2,048 characters, and must not
  contain `\`, `%`, control characters, `.`/`..` segments, or double slashes.
- Public paths are `GET /login`, `POST /api/auth/login`,
  `POST /api/auth/logout`, `GET /api/auth/session`, `GET /api/auth/csrf`,
  `/favicon.ico`, and `/_next/static/`.
- Unauthenticated API requests receive `401` JSON; unauthenticated page
  requests redirect with `307` to `/login`.
- If admin credentials are unconfigured, page requests receive a `503` HTML
  response and API requests receive `503` JSON.

### Sessions and CSRF

- Session tokens are stateless HMAC-SHA256 tokens stored in the
  `cas_admin_session` cookie (`HttpOnly`, `Secure`, `SameSite=Strict`). The
  payload is `{"sid","sub","iat","exp"}`, with an 8-hour TTL (max 24 hours) and
  300 seconds of clock skew.
- The signing key is derived from the admin username and password:
  `sha256("netgoat-cas-admin-session-v1\0" + username + "\0" + password)`.
  Changing the password invalidates all existing sessions.
- A server-side session registry (`lib/session-store.ts`) tracks active session
  IDs, is capped at 4,096 entries, and revokes on logout so a copied cookie
  stops working before it expires.
- The non-`HttpOnly` `cas_admin_csrf` cookie holds the CSRF token (`Secure`,
  `SameSite=Strict`, 24 hours). Every mutating request — including login and
  logout — must carry a matching `x-csrf-token` header and pass the
  same-origin check. The middleware issues the CSRF cookie on safe public/auth
  requests so the login form has a token before submission.
- All responses send `Cache-Control: no-store`.

### Auth routes

| Route | Method | Behavior |
| --- | --- | --- |
| `/api/auth/login` | `POST` | JSON body ≤ 4,096 bytes; CSRF + same-origin verified; rate limited per IP + username; constant-time credential comparison; registers the session and rotates CSRF on success, `401` on failure |
| `/api/auth/logout` | `POST` | Revokes the session ID and clears both cookies |
| `/api/auth/session` | `GET` | Returns the current session state |
| `/api/auth/csrf` | `GET` | Issues or returns the CSRF token |

### Dashboard pages

| Path | Purpose |
| --- | --- |
| `/login` | Sign-in form |
| `/` | Overview counts |
| `/instances` | Registered instances and join workflow |
| `/deployments` | Queued deployment records |
| `/config` | UI-managed CAS configuration |
| `/audit` | Audit log |

### CAS proxy route

`app/api/cas/[...path]/route.ts` forwards only this allowlist:

| Upstream route | Methods |
| --- | --- |
| `/health` | `GET` |
| `/api/overview` | `GET` |
| `/api/cluster` | `GET` |
| `/api/instances` | `GET` |
| `/api/instances/{id}` | `PATCH` (dynamic) |
| `/api/join-tokens` | `GET`, `POST` |
| `/api/join-tokens/{id}` | `DELETE` (dynamic) |
| `/api/join` | `POST` |
| `/api/config` | `GET`, `PUT` |
| `/api/deployments` | `GET`, `POST` |
| `/api/audit` | `GET` |

Anything else returns `404`. Path segments must match
`^[A-Za-z0-9._~-]+$`; dynamic IDs must match
`^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$`; search strings are capped at 2,048
characters. The proxy times out upstream requests after 10 seconds, caps
request bodies at 1 MiB and responses at 2 MiB, requires JSON `Content-Type`
on mutations except `DELETE`, passes upstream 4xx status/messages (truncated to
500 characters) through, and maps upstream 5xx to `502` and timeouts to `504`.
Responses carry `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

### Security headers

`next.config.ts` sets `output: "standalone"`, transpiles `@netgoat/ui`, sets
`poweredByHeader: false`, and applies:

- `Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'` plus the remaining directives
- `Strict-Transport-Security` (one year)
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`

## Getting Started

### Requirements

- Bun 1.4.5 or newer for local scripts (Node.js 26 for the production image)
- A running `cas-api` (see [`services/cas-api`](../../services/cas-api/README.md))

### Environment

Copy `.env.example` to `.env` (or `.env.local`) and fill it in:

| Variable | Default | Rules |
| --- | --- | --- |
| `CAS_URL` | `http://127.0.0.1:8088` | Base URL for the CAS API |
| `CAS_API_KEY` | empty | Sent as `Authorization: Bearer` by the server-side proxy only; never exposed to the browser |
| `CAS_ADMIN_USERNAME` | — | Required operator login; trimmed non-empty |
| `CAS_ADMIN_PASSWORD` | — | Required operator password; trimmed non-empty |

There are no default credentials. If either admin variable is blank, pages and
API routes fail closed with `503 Admin authentication is not configured.`
(page requests redirect to `/login?error=unconfigured` or refuse in
`requirePageSession`). In Compose, `CAS_ADMIN_USERNAME` defaults to `admin`
while `CAS_ADMIN_PASSWORD` is required; `scripts/generate-secrets.sh` can fill
it with a random value.

Set `CAS_PUBLIC_URL` on the Go API so generated join commands show the correct
host.

### Run locally

```bash
# terminal 1 — CAS API
cd services/cas-api
CAS_API_KEY=local-development-key-1234 go run .

# terminal 2 — CAS admin
cd apps/cas-admin
cp .env.example .env
bun run dev          # http://localhost:3200
```

From the repository root you can also run `npm install` once and use
`npm run dev:cas` / `npm run build:cas`.

### Join an instance

1. Open **Instances**, enter a node name, and choose **Generate join info**.
2. Copy the CAS URL, cluster fingerprint, and one-time join token.
3. Run the shown `netgoat-agent join …` command on the node, or choose
   **Complete join** in the admin with the node endpoint.
4. Store the returned **agent key** — it is shown once.

### Scripts

| Command | Purpose |
| --- | --- |
| `bun run dev` | Next.js dev server on port 3200 |
| `bun run build` | Production build (standalone output) |
| `bun run start` | Serve the production build on port 3200 |
| `bun run typecheck` | `tsc --noEmit` |
| `bun test lib` | Unit tests for auth and session helpers |

From the repository root, `./scripts/check.sh cas-admin` runs the typecheck and
test suite.

### Docker

The build context is the repository root so the image can include
`apps/cas-admin` and `packages/design-system`:

```bash
docker build -f apps/cas-admin/Dockerfile -t netgoat-cas-admin .
docker run --rm -p 3200:3200 --env-file .env netgoat-cas-admin
```

The image runs `apps/cas-admin/server.js` on distroless Node 26 non-root, port
`3200`, with a `/login` healthcheck. In Compose it runs read-only with a 32 MiB
`/tmp` tmpfs and a 256 MiB memory limit.

### Failure modes

| Symptom | Cause |
| --- | --- |
| Every page returns `503 Admin authentication is not configured.` | `CAS_ADMIN_USERNAME` or `CAS_ADMIN_PASSWORD` is blank; set both and restart |
| Login always fails with `401` | Wrong password, or the 15-minute lockout is active after five failures |
| All data calls return `502` | `cas-api` unreachable or `CAS_URL` wrong |
| All data calls return `401`/`403` at the API layer | `CAS_API_KEY` is missing or does not match `cas-api` |
| `400 Invalid request path` | The URL contains `%`, `\`, `//`, `..`, or control characters |
| Session lost after redeploy | Sessions are stateless and signed with the password; the in-memory revocation registry resets on restart, which only re-enables logged-out sessions until they expire |
| Panel restart leaves sessions invalid | The admin password changed — rotating it invalidates all sessions by design |

## Documentation

- [CAS admin service guide](../docs/content/docs/services/cas-admin.mdx)
- [CAS API service guide](../docs/content/docs/services/cas-api.mdx)
- [Environment template](.env.example) and [Dockerfile](Dockerfile)

## Roadmap

- Surface richer instance health and deployment progress once the CAS API
  gains an execution/agent transport.
- Expand operational views for cluster configuration and audit filtering.
- Broaden unit coverage around middleware path validation and proxy error
  mapping.

## Contributing

Work on a branch, keep pull requests focused, and run `bun run typecheck`,
`bun test lib`, and `bun run build` before requesting review. Never commit
`.env` files, real CAS API keys, or operator credentials.
