"use client"

import { useEffect, useState } from "react"
import {
  Button,
  Callout,
  Field,
  FieldLabel,
  Input,
  Surface,
} from "@netgoat/ui"
import { ensureCsrfToken } from "@/lib/csrf-client"

export function LoginForm({ unconfigured }: { unconfigured?: boolean }) {
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    void ensureCsrfToken()
  }, [])

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (loading) return
    setError(null)
    setLoading(true)
    try {
      const csrfToken = await ensureCsrfToken()
      if (!csrfToken) {
        setError("Could not initialize a secure session. Reload and try again.")
        return
      }
      const response = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ username, password }),
      })
      if (response.ok) {
        window.location.assign("/")
        return
      }
      let message = "Sign in failed"
      try {
        const payload: unknown = await response.json()
        if (
          payload &&
          typeof payload === "object" &&
          typeof (payload as { error?: unknown }).error === "string"
        ) {
          message = (payload as { error: string }).error
        }
      } catch {
        // Keep the generic message for non-JSON responses.
      }
      setError(message)
      setPassword("")
    } catch {
      setError("Sign in failed. Check your connection and try again.")
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="w-full max-w-sm space-y-6">
      <div className="space-y-1.5 text-center">
        <div className="mx-auto flex size-10 items-center justify-center rounded-lg bg-brand text-xs font-bold text-brand-foreground shadow-xs">
          CAS
        </div>
        <h1 className="font-calsans text-2xl tracking-tight">NetGoat Control</h1>
        <p className="text-sm text-muted-foreground">
          Sign in with your operator credentials to manage the cluster.
        </p>
      </div>

      {unconfigured ? (
        <Callout variant="danger" title="Not configured">
          Admin authentication is not configured. Set{" "}
          <code className="font-mono text-xs">CAS_ADMIN_USERNAME</code> and{" "}
          <code className="font-mono text-xs">CAS_ADMIN_PASSWORD</code> on the
          server.
        </Callout>
      ) : null}

      {error ? (
        <Callout variant="danger" title="Unable to sign in">
          {error}
        </Callout>
      ) : null}

      <Surface variant="raised" className="space-y-4">
        <form className="space-y-4" onSubmit={onSubmit} noValidate>
          <Field>
            <FieldLabel htmlFor="username">Username</FieldLabel>
            <Input
              id="username"
              name="username"
              autoComplete="username"
              autoFocus
              required
              maxLength={256}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="password">Password</FieldLabel>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              maxLength={1024}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
          <Button
            type="submit"
            variant="brand"
            className="w-full"
            disabled={loading || !username || !password}
          >
            {loading ? "Signing in…" : "Sign in"}
          </Button>
        </form>
      </Surface>
    </div>
  )
}
