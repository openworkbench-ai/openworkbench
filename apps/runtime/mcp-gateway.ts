import express from "express";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { OAuthError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { createMcpOAuth, MCP_SCOPE, type McpApp } from "./mcp-oauth.js";
import type { McpStore } from "./mcp-store.js";
import { sendJson } from "./http.js";

const ROOT = "/api/mcp/oauth";
const MAX_BODY = 16 * 1024;
async function jsonBody(req: IncomingMessage) {
  let body = "", bytes = 0;
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_BODY) throw new Error("Request too large.");
    body += chunk;
  }
  const value: unknown = JSON.parse(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
  return value as Record<string, unknown>;
}

export function createMcpGateway(options: {
  store: McpStore; origin: URL; engineUrl: string;
  app: (id: string) => McpApp | undefined; ownerOf: (id: string) => string | null;
  allowedOrigins?: string[];
}) {
  const { store, origin, engineUrl, app, ownerOf } = options;
  const oauth = createMcpOAuth(options);
  const sdk = express();
  sdk.disable("x-powered-by");
  // No trust-proxy inference: the canonical URL is deployment configuration.
  sdk.use(`${ROOT}/authorize`, authorizationHandler({ provider: oauth.provider }));
  sdk.use(`${ROOT}/token`, tokenHandler({ provider: oauth.provider }));
  sdk.use(`${ROOT}/register`, clientRegistrationHandler({ clientsStore: oauth.provider.clientsStore }));
  sdk.use(`${ROOT}/revoke`, revocationHandler({ provider: oauth.provider }));
  const metadata = {
    issuer: origin.href, authorization_endpoint: new URL(`${ROOT}/authorize`, origin).href,
    token_endpoint: new URL(`${ROOT}/token`, origin).href,
    registration_endpoint: new URL(`${ROOT}/register`, origin).href,
    revocation_endpoint: new URL(`${ROOT}/revoke`, origin).href,
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"], revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"], scopes_supported: [MCP_SCOPE],
  };
  const allowed = new Set([origin.origin, ...(options.allowedOrigins ?? [])]);
  function browserAllowed(req: IncomingMessage, res: ServerResponse) {
    const browserOrigin = req.headers.origin;
    if (browserOrigin && !allowed.has(browserOrigin)) { sendJson(res, 403, { error: "Origin not allowed." }); return false; }
    if (browserOrigin) {
      res.setHeader("Access-Control-Allow-Origin", browserOrigin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate,Mcp-Session-Id,MCP-Protocol-Version");
    }
    return true;
  }
  async function proxy(req: IncomingMessage, res: ServerResponse, appId: string) {
    const metadataUrl = new URL(`/.well-known/oauth-protected-resource/api/apps/${appId}/mcp`, origin).href;
    res.setHeader("Cache-Control", "no-store");
    if (!browserAllowed(req, res)) return;
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Authorization,Content-Type,Accept,MCP-Protocol-Version,Mcp-Session-Id,Last-Event-ID" }); res.end(); return;
    }
    if (!["POST", "GET", "DELETE"].includes(req.method ?? "")) { res.writeHead(405, { Allow: "GET,POST,DELETE,OPTIONS" }); res.end(); return; }
    try {
      const match = req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/i);
      if (!match) throw new Error("Authentication required.");
      const identity = await oauth.provider.verifyAccessToken(match[1]);
      if (identity.resource?.href !== oauth.resourceFor(appId)) throw new Error("Wrong resource.");
    } catch {
      res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl}", scope="${MCP_SCOPE}"`);
      sendJson(res, 401, { error: "Valid app authorization required." }); return;
    }
    const headers: Record<string, string> = {};
    for (const name of ["accept", "content-type", "mcp-protocol-version", "mcp-session-id", "last-event-id"]) {
      const value = req.headers[name]; if (typeof value === "string") headers[name] = value;
    }
    // Forward protocol headers only. Neither user cookies nor bearer tokens reach the engine.
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once("aborted", abort); res.once("close", abort);
    const timeout = setTimeout(abort, 5 * 60 * 1000);
    try {
      let body: Buffer | undefined;
      if (req.method === "POST") {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) {
          size += Buffer.byteLength(chunk);
          if (size > 1024 * 1024) { sendJson(res, 413, { error: "MCP request exceeds 1 MiB." }); return; }
          chunks.push(Buffer.from(chunk));
        }
        body = Buffer.concat(chunks);
      }
      const upstream = await fetch(new URL(`/mcp/${appId}`, engineUrl), { method: req.method, headers, body: body ? new Uint8Array(body) : undefined, signal: controller.signal, redirect: "error" });
      res.statusCode = upstream.status;
      for (const name of ["content-type", "mcp-session-id", "mcp-protocol-version", "allow", "retry-after"]) {
        const value = upstream.headers.get(name); if (value) res.setHeader(name, value);
      }
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream), res);
      else res.end();
    } catch {
      if (!res.headersSent && !res.destroyed) sendJson(res, 502, { error: "App MCP server is unavailable." });
      else if (!res.destroyed) res.destroy();
    } finally {
      clearTimeout(timeout); req.off("aborted", abort); res.off("close", abort);
    }
  }
  return {
    oauth,
    async handlePublic(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      const mcp = url.pathname.match(/^\/api\/apps\/([a-zA-Z0-9_-]+)\/mcp$/);
      const prm = url.pathname.match(/^\/\.well-known\/oauth-protected-resource\/api\/apps\/([a-zA-Z0-9_-]+)\/mcp$/);
      const isSdk = url.pathname.startsWith(`${ROOT}/`);
      if (!mcp && !prm && !isSdk && url.pathname !== "/.well-known/oauth-authorization-server") return false;
      // Host validation prevents DNS rebinding against a loopback installation.
      if (req.headers.host?.toLowerCase() !== origin.host.toLowerCase()) { sendJson(res, 421, { error: "Use the configured MCP_PUBLIC_URL host." }); return true; }
      if (mcp) { await proxy(req, res, mcp[1]); return true; }
      if (isSdk) {
        await new Promise<void>((resolve) => {
          res.once("finish", resolve); res.once("close", resolve);
          sdk(req as express.Request, res as express.Response, () => { sendJson(res, 404, { error: "Unknown OAuth endpoint." }); resolve(); });
        }); return true;
      }
      if (req.method === "OPTIONS") { res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,OPTIONS" }); res.end(); return true; }
      if (req.method !== "GET") { res.writeHead(405, { Allow: "GET,OPTIONS" }); res.end(); return true; }
      if (prm) {
        // Discovery describes the resource; actual app existence and ownership remain protected.
        sendJson(res, 200, { resource: oauth.resourceFor(prm[1]), authorization_servers: [origin.href], scopes_supported: [MCP_SCOPE], bearer_methods_supported: ["header"] });
      } else sendJson(res, 200, metadata);
      return true;
    },
    async handleUser(req: IncomingMessage, res: ServerResponse, url: URL, userId: string): Promise<boolean> {
      const management = url.pathname.match(/^\/api\/apps\/([a-zA-Z0-9_-]+)\/mcp-access(?:\/([a-zA-Z0-9_-]+))?$/);
      const consent = url.pathname === "/api/mcp/consent";
      if (!management && !consent) return false;
      // Session-bearing management endpoints must be called from our own UI.
      if (req.method !== "GET" && req.headers.origin !== origin.origin) { sendJson(res, 403, { error: "Same-origin request required." }); return true; }
      try {
        if (consent) {
          const id = url.searchParams.get("request") ?? "";
          if (req.method === "GET") sendJson(res, 200, oauth.consent(id, userId));
          else if (req.method === "POST") {
            const body = await jsonBody(req);
            if (typeof body.csrf !== "string" || typeof body.allow !== "boolean") throw new Error("Invalid consent.");
            sendJson(res, 200, { redirect: oauth.decide(id, userId, body.csrf, body.allow) });
          } else { res.writeHead(405); res.end(); }
          return true;
        }
        const appId = management![1], action = management![2];
        if (!app(appId) || ownerOf(appId) !== userId) { sendJson(res, 404, { error: "Unknown app." }); return true; }
        if (req.method === "GET" && !action) {
          sendJson(res, 200, { enabled: store.enabled(appId), url: oauth.resourceFor(appId), tools: app(appId)!.tools, connections: oauth.connections(appId, userId) });
        } else if (req.method === "POST" && !action) {
          const body = await jsonBody(req);
          if (typeof body.enabled !== "boolean") throw new Error("enabled must be a boolean.");
          if (body.enabled) store.setEnabled(appId, true); else oauth.disable(appId);
          sendJson(res, 200, { enabled: store.enabled(appId) });
        } else if (req.method === "POST" && action === "tokens") {
          const body = await jsonBody(req);
          if (typeof body.name !== "string" || !body.name.trim() || body.name.length > 80) throw new Error("Enter a token name (1–80 characters).");
          sendJson(res, 201, oauth.manual(appId, userId, body.name.trim()));
        } else if (req.method === "DELETE" && action) {
          oauth.revoke(action, appId, userId); sendJson(res, 200, { ok: true });
        } else { res.writeHead(405); res.end(); }
      } catch (error) {
        sendJson(res, 400, { error: error instanceof OAuthError || error instanceof Error ? error.message : "Invalid request." });
      }
      return true;
    },
  };
}
