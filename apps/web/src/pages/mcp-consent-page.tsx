import { useEffect, useState } from "react"
import { useSearchParams } from "react-router-dom"
import { Button } from "@/components/ui/button"
import { mcpRequest, type McpConsent } from "@/lib/mcp-api"

export function McpConsentPage() {
  const [params] = useSearchParams()
  const request = params.get("request") ?? ""
  const [consent, setConsent] = useState<McpConsent | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const path = `/api/mcp/consent?request=${encodeURIComponent(request)}`
  useEffect(() => {
    const controller = new AbortController()
    setConsent(null); setError("")
    mcpRequest<McpConsent>(path, { signal: controller.signal }).then(setConsent).catch(err => {
      if (!controller.signal.aborted) setError(err.message)
    })
    return () => controller.abort()
  }, [path])
  async function decide(allow: boolean) {
    if (!consent) return
    setBusy(true); setError("")
    try {
      const result = await mcpRequest<{ redirect: string }>(path, { method: "POST", body: JSON.stringify({ allow, csrf: consent.csrf }) })
      window.location.assign(result.redirect)
    } catch (err) { setError(err instanceof Error ? err.message : "Authorization failed."); setBusy(false) }
  }
  return <div className="mx-auto w-full max-w-xl space-y-5 overflow-y-auto p-8">
    <h1 className="text-2xl font-semibold">Authorize app access</h1>
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {consent ? <>
      <p><strong>{consent.clientName}</strong> is requesting access to <strong>{consent.app.name}</strong>.</p>
      <p>This connection can run all of this app’s declared tools, including tools that change or delete data and tools added in future updates. Other apps and your account settings are excluded.</p>
      <div className="rounded-lg border p-4"><h2 className="font-semibold">Available tools</h2><ul className="mt-2 space-y-2">{consent.app.tools.map(tool => <li key={tool.name}><code>{tool.name}</code>{tool.description && <p className="text-sm text-muted-foreground">{tool.description}</p>}</li>)}</ul></div>
      <p className="text-sm text-muted-foreground">The client name is supplied by the requesting application. Continue only if you started this connection.</p>
      <p className="text-sm">Return address: <code className="break-all">{consent.redirectUri}</code></p>
      <p className="text-sm text-muted-foreground">{new URL(consent.redirectUri).protocol === "http:" ? "The callback runs on your computer. Make sure it belongs to the client you just opened. " : ""}Access lasts up to 30 days. You can revoke it at any time in the app’s Connect tab.</p>
      <div className="flex gap-3"><Button disabled={busy} onClick={() => decide(true)}>Allow access</Button><Button variant="outline" disabled={busy} onClick={() => decide(false)}>Deny</Button></div>
    </> : !error && <p role="status">Loading authorization request…</p>}
  </div>
}
