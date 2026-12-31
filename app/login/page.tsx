import type { Metadata } from "next"
import { LoginForm } from "@/components/login-form"

export const metadata: Metadata = {
  title: "Sign in",
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[] }>
}) {
  const params = await searchParams
  const unconfigured = params.error === "unconfigured"
  return (
    <main className="relative flex min-h-svh items-center justify-center bg-surface px-4 py-10 text-foreground">
      <LoginForm unconfigured={unconfigured} />
    </main>
  )
}
