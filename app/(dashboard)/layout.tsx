import { CasShell } from "@/components/cas-shell"
import { requirePageSession } from "@/lib/auth-server"

// The shell is session-gated and must never be prerendered: doing so bakes the
// build-time redirect (for example `/login?error=unconfigured` when CAS admin
// credentials are only supplied at runtime) into static HTML.
export const dynamic = "force-dynamic"

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  await requirePageSession()
  return <CasShell>{children}</CasShell>
}
