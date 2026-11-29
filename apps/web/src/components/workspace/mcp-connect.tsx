import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { accessPath, mcpRequest, type McpAccess } from "@/lib/mcp-api"

export function McpConnect({ appId }: { appId: string }) {
  const [access, setAccess] = useState<McpAccess | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [name, setName] = useState("")
  const [token, setToken] = useState("")
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setAccess(null); setError(""); setToken("")
    mcpRequest<McpAccess>(accessPath(appId), { signal: controller.signal }).then(setAccess).catch(err => {
      if (!controller.signal.aborted) setError(err.message)
    })
    return () => controller.abort()
  }, [appId])
  async function change(path: string, method: string, body?: unknown) {
    setBusy(true); setError(""); setCopied(false); setToken("")
    try {
      const result = await mcpRequest<{ token?: string }>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) })
      if (result.token) { setToken(result.token); setName("") }
      setAccess(await mcpRequest<McpAccess>(accessPath(appId)))
    } catch (err) { setError(err instanceof Error ? err.message : "Request failed.") }
    finally { setBusy(false) }
  }
  async function copy(value: string) {
    try { await navigator.clipboard.writeText(value); setCopied(true) }
    catch { setError("Could not copy. Select and copy the text manually.") }
  }
  return <section className="mx-auto w-full max-w-3xl space-y-6 p-6" aria-labelledby="mcp-title">
    <div><h1 id="mcp-title" className="text-2xl font-semibold">Connect with MCP</h1>
      <p className="mt-2 text-muted-foreground">Let Claude Code and other MCP clients use this app’s declared tools. Sign in through this Open Workbench instance.</p></div>
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {!access ? <p role="status">{error ? "Connection settings unavailable." : "Loading connection settings…"}</p> : <>
      <div className="rounded-lg border p-4 space-y-3">
        <p>External access is <strong>{access.enabled ? "enabled" : "disabled"}</strong>.</p>
        <p className="text-sm text-muted-foreground">Connections can run all declared tools, including tools that change or delete data and tools added in future app updates. Disabling access revokes all existing connections.</p>
        <Button disabled={busy} variant={access.enabled ? "outline" : "primary"} onClick={() => change(accessPath(appId), "POST", { enabled: !access.enabled })}>{access.enabled ? "Disable MCP access" : "Enable MCP access"}</Button>
      </div>
      <div className="space-y-3">
        <h2 className="text-lg font-semibold">Claude Code</h2>
        <p className="text-sm">Add this server, then use <code>/mcp</code> in Claude Code to sign in and approve access.</p>
        <pre className="overflow-x-auto rounded-lg bg-muted p-4 text-sm">{`claude mcp add --transport http ${appId} ${access.url}`}</pre>
        <Button variant="outline" disabled={!access.enabled} onClick={() => copy(`claude mcp add --transport http ${appId} ${access.url}`)}>Copy command</Button>
        <label className="block text-sm">MCP server URL<Input readOnly value={access.url} className="mt-1" /></label>
        <p className="text-sm text-muted-foreground">A localhost URL works on this computer. For another computer, use your instance’s configured HTTPS address.</p>
      </div>
      <div className="space-y-2"><h2 className="text-lg font-semibold">Available tools ({access.tools.length})</h2>
        {access.tools.length ? <ul className="space-y-2">{access.tools.map(tool => <li key={tool.name}><code>{tool.name}</code>{tool.description && <p className="text-sm text-muted-foreground">{tool.description}</p>}</li>)}</ul> : <p>This app has no declared tools. Add tools before connecting an agent.</p>}
      </div>
      <div className="space-y-3"><h2 className="text-lg font-semibold">Connections</h2>
        {access.connections.length ? <ul className="space-y-3">{access.connections.map(connection => <li key={connection.id} className="flex items-center justify-between gap-3 rounded-lg border p-3">
          <div><p>{connection.name} <span className="text-xs text-muted-foreground">{connection.kind === "oauth" ? "Browser login" : "App token"}</span></p><p className="text-sm text-muted-foreground">Expires {new Date(connection.expiresAt).toLocaleString()}</p></div>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => change(`${accessPath(appId)}/${connection.id}`, "DELETE")}>Revoke</Button>
        </li>)}</ul> : <p className="text-sm text-muted-foreground">No active connections.</p>}
      </div>
      <details className="rounded-lg border p-4"><summary className="cursor-pointer font-medium">App tokens for scripts</summary>
        <p className="my-3 text-sm text-muted-foreground">Use an app token when browser login is unavailable. It expires after 30 days. Send it as an Authorization: Bearer header. Store it in an environment variable, outside your repository.</p>
        <form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); void change(`${accessPath(appId)}/tokens`, "POST", { name }) }}>
          <Input aria-label="Token name" placeholder="Token name" maxLength={80} value={name} onChange={event => setName(event.target.value)} className="max-w-xs" />
          <Button disabled={busy || !access.enabled || !name.trim()}>Create token</Button>
        </form>
        {token && <div className="mt-3 space-y-2"><p role="status" className="text-sm">Copy this token now. It will not be shown again.</p><Input aria-label="New app token" readOnly value={token} /><Button variant="outline" onClick={() => copy(token)}>Copy token</Button><Button variant="ghost" onClick={() => setToken("")}>Dismiss</Button></div>}
      </details>
      {copied && <p role="status" className="text-sm">Copied.</p>}
    </>}
  </section>
}
