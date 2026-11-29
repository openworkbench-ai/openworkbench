import { randomUUID } from "node:crypto";
import type { OAuthServerProvider, AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { newSecret, tokenHash, type McpStore } from "./mcp-store.js";

export const MCP_SCOPE = "app:tools";
const HOUR = 60 * 60 * 1000;
const MONTH = 30 * 24 * HOUR;
export interface McpApp { id: string; name: string; tools: Array<{ name: string; description?: string }> }
export interface Grant {
  id: string; appId: string; userId: string; clientId: string; name: string;
  kind: "oauth" | "manual"; createdAt: number; expiresAt: number;
}
interface Pending { clientId: string; appId: string; params: Omit<AuthorizationParams, "resource"> & { resource: string }; expiresAt: number; userId?: string; csrfHash?: string }
interface Code { grantId: string; clientId: string; challenge: string; redirectUri: string; resource: string }
interface Token { grantId: string; used?: boolean }

export const isLoopback = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
export function publicOrigin(value: string): URL {
  const url = new URL(value);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url))) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("MCP_PUBLIC_URL must be an HTTPS origin, or an HTTP localhost/127.0.0.1 origin for local use (without a path).");
  }
  return url;
}

export function createMcpOAuth(options: {
  store: McpStore; origin: URL; app: (id: string) => McpApp | undefined;
  ownerOf: (id: string) => string | null;
}) {
  const { store, origin, app, ownerOf } = options;
  const resourceFor = (id: string) => new URL(`/api/apps/${encodeURIComponent(id)}/mcp`, origin).href;
  function appForResource(resource?: URL): McpApp {
    const match = resource?.pathname.match(/^\/api\/apps\/([a-zA-Z0-9_-]+)\/mcp$/);
    const found = match && resource?.href === resourceFor(match[1]) ? app(match[1]) : undefined;
    if (!found || !store.enabled(found.id)) throw new InvalidRequestError("The app is unavailable or MCP access is disabled.");
    return found;
  }
  function validGrant(id: string): Grant {
    const grant = store.get<Grant>("grant", id);
    if (!grant || !store.enabled(grant.appId) || !app(grant.appId) || ownerOf(grant.appId) !== grant.userId) throw new InvalidGrantError("Connection expired or revoked.");
    return grant;
  }
  function validCode(client: OAuthClientInformationFull, code: string): Code {
    const entry = store.get<Code>("code", tokenHash(code));
    if (!entry || entry.clientId !== client.client_id) throw new InvalidGrantError("Invalid or expired authorization code.");
    validGrant(entry.grantId);
    return entry;
  }
  function issue(grant: Grant) {
    const access = newSecret(), refresh = newSecret();
    store.put("access", tokenHash(access), { grantId: grant.id }, Math.min(store.now() + HOUR, grant.expiresAt));
    store.put("refresh", tokenHash(refresh), { grantId: grant.id }, grant.expiresAt);
    return { access_token: access, refresh_token: refresh, token_type: "Bearer", expires_in: Math.floor(Math.min(HOUR, grant.expiresAt - store.now()) / 1000), scope: MCP_SCOPE };
  }
  const clientsStore: OAuthServerProvider["clientsStore"] = {
    getClient: (id) => store.get<OAuthClientInformationFull>("client", id),
    registerClient(client) {
      if (client.token_endpoint_auth_method !== "none") throw new InvalidClientMetadataError("Use a public client with token_endpoint_auth_method=none and PKCE.");
      if (!client.redirect_uris.length || client.redirect_uris.length > 10) throw new InvalidClientMetadataError("Register between one and ten redirect URIs.");
      for (const uri of client.redirect_uris) {
        const url = new URL(uri);
        if (url.username || url.password || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url)))) throw new InvalidClientMetadataError("Redirect URIs require HTTPS or HTTP loopback.");
      }
      const registered: OAuthClientInformationFull = { ...client, client_id: randomUUID(), client_id_issued_at: Math.floor(store.now()/1000), client_secret: undefined, client_secret_expires_at: undefined };
      // Client registration outlives grants; unused registrations expire after a year.
      store.put("client", registered.client_id, registered, store.now() + 365 * 24 * HOUR);
      return registered;
    },
  };
  const provider: OAuthServerProvider = {
    clientsStore,
    async authorize(client, params, res) {
      const found = appForResource(params.resource);
      if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) throw new InvalidRequestError("Invalid S256 challenge.");
      if (params.scopes?.some(scope => scope !== MCP_SCOPE)) throw new InvalidScopeError("Only app:tools is supported.");
      const id = newSecret(), expiresAt = store.now() + 10 * 60 * 1000;
      store.put("pending", tokenHash(id), { clientId: client.client_id, appId: found.id, params: { ...params, resource: resourceFor(found.id) }, expiresAt } satisfies Pending, expiresAt);
      res.redirect(new URL(`/mcp/authorize?request=${id}`, origin).href);
    },
    async challengeForAuthorizationCode(client, code) { return validCode(client, code).challenge; },
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
      return store.transaction(() => {
        const entry = validCode(client, code);
        if (redirectUri !== entry.redirectUri || resource?.href !== entry.resource) throw new InvalidGrantError("Redirect URI or resource mismatch.");
        store.remove("code", tokenHash(code));
        return issue(validGrant(entry.grantId));
      });
    },
    async exchangeRefreshToken(client, refresh, scopes, resource) {
      const entry = store.get<Token>("refresh", tokenHash(refresh));
      if (!entry) throw new InvalidGrantError("Invalid refresh token.");
      const grant = validGrant(entry.grantId);
      if (grant.clientId !== client.client_id || resource?.href !== resourceFor(grant.appId)) throw new InvalidGrantError("Client or resource mismatch.");
      if (entry.used) {
        store.remove("grant", grant.id);
        throw new InvalidGrantError("Refresh token reuse: connection revoked.");
      }
      if (scopes?.some(scope => scope !== MCP_SCOPE)) throw new InvalidScopeError("Scope cannot be expanded.");
      return store.transaction(() => {
        store.put("refresh", tokenHash(refresh), { ...entry, used: true }, grant.expiresAt);
        return issue(grant);
      });
    },
    async verifyAccessToken(token) {
      const entry = store.get<Token>("access", tokenHash(token)) ?? store.get<Token>("manual", tokenHash(token));
      if (!entry) throw new InvalidTokenError("Invalid or expired access token.");
      try {
        const grant = validGrant(entry.grantId);
        return { token, clientId: grant.clientId, scopes: [MCP_SCOPE], resource: new URL(resourceFor(grant.appId)), extra: { userId: grant.userId, appId: grant.appId } };
      } catch { throw new InvalidTokenError("Connection unavailable or revoked."); }
    },
    async revokeToken(client, request) {
      const hashed = tokenHash(request.token);
      const entry = store.get<Token>("access", hashed) ?? store.get<Token>("refresh", hashed);
      const grant = entry && store.get<Grant>("grant", entry.grantId);
      if (grant?.clientId === client.client_id) store.remove("grant", grant.id);
    },
  };
  function pendingFor(id: string, userId: string): Pending {
    const pending = store.get<Pending>("pending", tokenHash(id));
    if (!pending || ownerOf(pending.appId) !== userId || !app(pending.appId) || !store.enabled(pending.appId)) throw new InvalidRequestError("Authorization request unavailable or expired.");
    return pending;
  }
  return {
    provider, resourceFor,
    consent(id: string, userId: string) {
      const pending = pendingFor(id, userId), csrf = newSecret();
      store.put("pending", tokenHash(id), { ...pending, userId, csrfHash: tokenHash(csrf) }, pending.expiresAt);
      const client = store.get<OAuthClientInformationFull>("client", pending.clientId);
      return { app: app(pending.appId)!, clientName: client?.client_name ?? "MCP client", redirectUri: pending.params.redirectUri, csrf };
    },
    decide(id: string, userId: string, csrf: string, allow: boolean) {
      return store.transaction(() => {
        const pending = pendingFor(id, userId);
        if (pending.userId !== userId || pending.csrfHash !== tokenHash(csrf)) throw new InvalidRequestError("Invalid consent confirmation.");
        store.remove("pending", tokenHash(id));
        const redirect = new URL(pending.params.redirectUri);
        if (pending.params.state) redirect.searchParams.set("state", pending.params.state);
        if (!allow) { redirect.searchParams.set("error", "access_denied"); return redirect.href; }
        const grant: Grant = { id: randomUUID(), userId, appId: pending.appId, clientId: pending.clientId,
          name: store.get<OAuthClientInformationFull>("client", pending.clientId)?.client_name ?? "MCP client", kind: "oauth", createdAt: store.now(), expiresAt: store.now() + MONTH };
        store.put("grant", grant.id, grant, grant.expiresAt);
        const code = newSecret();
        store.put("code", tokenHash(code), { grantId: grant.id, clientId: grant.clientId, challenge: pending.params.codeChallenge, redirectUri: pending.params.redirectUri, resource: pending.params.resource } satisfies Code, store.now() + 60 * 1000);
        redirect.searchParams.set("code", code);
        return redirect.href;
      });
    },
    connections(appId: string, userId: string) {
      return store.list<Grant>("grant").filter(g => g.appId === appId && g.userId === userId).map(({ recordId: _recordId, ...grant }) => grant);
    },
    revoke(id: string, appId: string, userId: string) {
      const grant = store.get<Grant>("grant", id);
      if (grant?.appId === appId && grant.userId === userId) store.remove("grant", id);
    },
    disable(appId: string) {
      store.setEnabled(appId, false);
      for (const grant of store.list<Grant>("grant")) if (grant.appId === appId) store.remove("grant", grant.id);
      for (const pending of store.list<Pending>("pending")) if (pending.appId === appId) store.remove("pending", pending.recordId);
    },
    manual(appId: string, userId: string, name: string) {
      if (ownerOf(appId) !== userId || !store.enabled(appId) || !app(appId)) throw new InvalidRequestError("App unavailable.");
      const token = newSecret(), grant: Grant = { id: randomUUID(), appId, userId, name, clientId: "manual", kind: "manual", createdAt: store.now(), expiresAt: store.now() + MONTH };
      store.transaction(() => {
        store.put("grant", grant.id, grant, grant.expiresAt);
        store.put("manual", tokenHash(token), { grantId: grant.id }, grant.expiresAt);
      });
      return { token, connection: grant };
    },
  };
}
