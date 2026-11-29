import { AUTH_REQUIRED_EVENT } from "@/lib/api"

export interface McpConnection {
  id: string; name: string; kind: "oauth" | "manual"; createdAt: number; expiresAt: number
}
export interface McpAccess {
  enabled: boolean; url: string; tools: { name: string; description?: string }[]; connections: McpConnection[]
}
export interface McpConsent {
  app: { id: string; name: string; tools: { name: string; description?: string }[] }
  clientName: string; redirectUri: string; csrf: string
}
export async function mcpRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } })
  if (response.status === 401) window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT))
  const body = await response.json()
  if (!response.ok) throw new Error(body.error ?? "MCP request failed.")
  return body as T
}
export const accessPath = (appId: string) => `/api/apps/${encodeURIComponent(appId)}/mcp-access`
