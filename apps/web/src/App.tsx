import { useEffect, useState } from "react"
import { Navigate, Route, Routes } from "react-router-dom"

import { LoginGate } from "@/components/auth/login-gate"
import { Sidebar } from "@/components/shell/sidebar"
import { Toaster } from "@/components/ui/toast"
import { AUTH_REQUIRED_EVENT, fetchAuthStatus, type AuthUser, type SignInMethod } from "@/lib/api"
import { AgentPage } from "@/pages/agent-page"
import { AppWorkspacePage } from "@/pages/app-workspace-page"
import { McpConsentPage } from "@/pages/mcp-consent-page"
import { AppsPage } from "@/pages/apps-page"

function App() {
  const [authState, setAuthState] = useState<"checking" | "authenticated" | "required">("checking")
  const [user, setUser] = useState<AuthUser | null>(null)
  const [signIn, setSignIn] = useState<SignInMethod>({ kind: "password", signupOpen: false })

  useEffect(() => {
    const requireAuth = () => {
      setUser(null)
      setAuthState("required")
    }
    window.addEventListener(AUTH_REQUIRED_EVENT, requireAuth)
    fetchAuthStatus()
      .then((status) => {
        setSignIn(status.signIn)
        setUser(status.user ?? null)
        setAuthState(status.authenticated ? "authenticated" : "required")
      })
      .catch(() => setAuthState("required"))
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, requireAuth)
  }, [])

  if (authState === "checking") {
    return (
      <main className="grid min-h-dvh place-items-center bg-canvas">
        <span className="font-mono text-xs uppercase tracking-[0.16em] text-muted-foreground">Opening workbench…</span>
      </main>
    )
  }

  if (authState === "required") {
    return (
      <LoginGate
        signIn={signIn}
        onAuthenticated={(authenticated) => {
          setUser(authenticated)
          setAuthState("authenticated")
        }}
      />
    )
  }

  return (
    <div className="flex h-dvh bg-canvas">
      <Sidebar user={user} />
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
        <Routes>
          <Route path="/" element={<AgentPage />} />
          <Route path="/mcp/authorize" element={<McpConsentPage />} />
          <Route path="/apps" element={<AppsPage />} />
          <Route path="/apps/:id" element={<AppWorkspacePage />} />
          <Route path="/build" element={<Navigate to="/apps" replace />} />
        </Routes>
      </main>
      <Toaster />
    </div>
  )
}

export { App }
