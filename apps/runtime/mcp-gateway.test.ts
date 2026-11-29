import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpGateway } from "./mcp-gateway.js";
import { createMcpStore } from "./mcp-store.js";
import { publicOrigin } from "./mcp-oauth.js";

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
const app = { id: "workouts", name: "Workouts", tools: [{ name: "list_workouts", description: "List workouts" }] };
const verifier = "a".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");

test("public origin accepts local HTTP and remote HTTPS, rejecting insecure deployment and URL injection", () => {
  for (const value of ["http://localhost:5173", "http://127.0.0.1:8788", "https://workbench.example.com"]) assert.ok(publicOrigin(value));
  for (const value of ["http://pi.local", "http://192.168.1.2", "https://user:password@example.com", "https://example.com/path", "https://example.com?foo=bar", "https://example.com#fragment", "file:///tmp"]) assert.throws(() => publicOrigin(value));
});

test("OAuth to real MCP client: discovery, consent, PKCE, audience, calls, UI resources, refresh and revocation", async t => {
  let active = true;
  let upstreamAuthorization: string | undefined;
  let owner = "alice";
  const upstream = createServer(async (req, res) => {
    upstreamAuthorization = req.headers.authorization;
    if (!active) { res.writeHead(404); res.end(); return; }
    const server = new McpServer({ name: "workouts", version: "1" });
    server.registerTool("list_workouts", { description: "List workouts", _meta: { ui: { resourceUri: "ui://workouts/list.html" } } }, async () => ({ content: [{ type: "text", text: "Workout A" }] }));
    server.registerResource("list", "ui://workouts/list.html", { mimeType: "text/html;profile=mcp-app" }, async uri => ({ contents: [{ uri: uri.href, mimeType: "text/html;profile=mcp-app", text: "<html>Workouts</html>" }] }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  });
  const engineUrl = await listen(upstream);
  t.after(() => close(upstream));
  let now = Date.now();
  const store = createMcpStore(":memory:", () => now);
  t.after(() => store.close());
  let gateway: ReturnType<typeof createMcpGateway>;
  const http = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://test.invalid");
    if (await gateway.handlePublic(req, res, url)) return;
    const user = req.headers.cookie === "user=alice" ? "alice" : "bob";
    if (await gateway.handleUser(req, res, url, user)) return;
    res.writeHead(404); res.end();
  });
  const origin = await listen(http);
  t.after(() => close(http));
  gateway = createMcpGateway({ store, origin: publicOrigin(origin), engineUrl, app: id => id === app.id || id === "other" ? { ...app, id } : undefined, ownerOf: () => owner });
  const resource = `${origin}/api/apps/workouts/mcp`;
  const management = `${origin}/api/apps/workouts/mcp-access`;
  async function manage(method: string, body?: unknown, suffix = "", extra?: Record<string, string>) {
    return fetch(management + suffix, { method, headers: { cookie: "user=alice", Origin: origin, "Content-Type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  const meta = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  assert.equal((await (await fetch(management, { headers: { cookie: "user=alice" } })).json()).enabled, false);
  assert.equal((await manage("POST", { enabled: true }, "", { Origin: "https://evil.example" })).status, 403);
  assert.equal((await manage("POST", { enabled: true }, "", { cookie: "user=bob" })).status, 404);
  assert.equal((await manage("POST", { enabled: true })).status, 200);
  const unauthorized = await fetch(resource);
  assert.equal(unauthorized.status, 401);
  const prm = unauthorized.headers.get("www-authenticate")!.match(/resource_metadata="([^"]+)"/)![1];
  assert.equal((await (await fetch(prm)).json()).resource, resource);
  const wrongHost = await new Promise<number>(resolve => {
    httpRequest(resource, { headers: { Host: "evil.example" } }, response => { response.resume(); resolve(response.statusCode!); }).end();
  });
  assert.equal(wrongHost, 421);
  assert.equal((await fetch(resource, { headers: { Origin: "https://evil.example" } })).status, 403);
  const preflight = await fetch(resource, { method: "OPTIONS", headers: { Origin: origin } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers")!, /Authorization/);

  async function register(redirect = "http://127.0.0.1:54321/callback") {
    return fetch(meta.registration_endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Test Claude client", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) });
  }
  assert.equal((await register("http://evil.example/callback")).status, 400);
  const client = await (await register()).json();
  assert.ok(client.client_id);
  async function begin(extra: Record<string, string> = {}) {
    return fetch(`${meta.authorization_endpoint}?${new URLSearchParams({ client_id: client.client_id, redirect_uri: client.redirect_uris[0], response_type: "code", code_challenge: challenge, code_challenge_method: "S256", resource, scope: "app:tools", state: "my-state", ...extra })}`, { redirect: "manual" });
  }
  assert.equal((await begin({ redirect_uri: "http://127.0.0.1:54321/evil" })).status, 400);
  const missingResource = await begin({ resource: `${origin}/api/apps/no-app/mcp` });
  assert.match(missingResource.headers.get("location")!, /error=invalid_request/);
  const unprotected = await begin({ code_challenge_method: "plain" });
  assert.match(unprotected.headers.get("location")!, /error=invalid_request/);
  async function consentStart() {
    const started = await begin();
    assert.equal(started.status, 302);
    const request = new URL(started.headers.get("location")!).searchParams.get("request")!;
    const path = `${origin}/api/mcp/consent?request=${request}`;
    assert.equal((await fetch(path)).status, 400);
    const consent = await (await fetch(path, { headers: { cookie: "user=alice" } })).json();
    assert.equal(consent.app.id, "workouts");
    return { path, csrf: consent.csrf };
  }
  async function decide(path: string, csrf: string, allow: boolean) {
    return fetch(path, { method: "POST", headers: { cookie: "user=alice", Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ csrf, allow }) });
  }
  const denied = await consentStart();
  const denial = await (await decide(denied.path, denied.csrf, false)).json();
  assert.equal(new URL(denial.redirect).searchParams.get("error"), "access_denied");
  const pending = await consentStart();
  assert.equal((await decide(pending.path, "wrong-csrf", true)).status, 400);
  const approved = await (await decide(pending.path, pending.csrf, true)).json();
  const callback = new URL(approved.redirect);
  assert.equal(callback.searchParams.get("state"), "my-state");
  assert.equal((await decide(pending.path, pending.csrf, true)).status, 400);
  const code = callback.searchParams.get("code")!;
  const token = (body: Record<string, string>) => fetch(meta.token_endpoint, { method: "POST", body: new URLSearchParams({ client_id: client.client_id, resource, ...body }) });
  assert.equal((await token({ grant_type: "authorization_code", code, code_verifier: "b".repeat(64), redirect_uri: client.redirect_uris[0] })).status, 400);
  assert.equal((await token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: client.redirect_uris[0], resource: `${origin}/api/apps/other/mcp` })).status, 400);
  const exchanged = await token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: client.redirect_uris[0] });
  assert.equal(exchanged.status, 200);
  const tokens = await exchanged.json();
  assert.ok(tokens.access_token && tokens.refresh_token);
  assert.equal((await token({ grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: client.redirect_uris[0] })).status, 400);
  const clientMcp = new Client({ name: "external-test", version: "1" });
  await clientMcp.connect(new StreamableHTTPClientTransport(new URL(resource), { requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } } }));
  t.after(() => clientMcp.close());
  const tools = await clientMcp.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ["list_workouts"]);
  assert.ok(tools.tools[0]._meta?.ui);
  assert.match(JSON.stringify(await clientMcp.callTool({ name: "list_workouts", arguments: {} })), /Workout A/);
  assert.match(JSON.stringify(await clientMcp.readResource({ uri: "ui://workouts/list.html" })), /<html>Workouts/);
  assert.equal(upstreamAuthorization, undefined);
  assert.equal((await fetch(`${origin}/api/apps/other/mcp`, { headers: { Authorization: `Bearer ${tokens.access_token}` } })).status, 401);
  active = false;
  assert.equal((await fetch(resource, { headers: { Authorization: `Bearer ${tokens.access_token}` } })).status, 404);
  active = true;
  const refreshed = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(refreshed.status, 200);
  const fresh = await refreshed.json();
  assert.notEqual(fresh.refresh_token, tokens.refresh_token);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status, 400);
  assert.equal((await fetch(resource, { headers: { Authorization: `Bearer ${fresh.access_token}` } })).status, 401);

  const pending2 = await consentStart();
  const callback2 = new URL((await (await decide(pending2.path, pending2.csrf, true)).json()).redirect);
  const oauth2 = await (await token({ grant_type: "authorization_code", code: callback2.searchParams.get("code")!, code_verifier: verifier, redirect_uri: client.redirect_uris[0] })).json();
  now += 60 * 60 * 1000 + 1;
  assert.equal((await fetch(resource, { headers: { Authorization: `Bearer ${oauth2.access_token}` } })).status, 401);
  const renewed = await (await token({ grant_type: "refresh_token", refresh_token: oauth2.refresh_token })).json();
  assert.ok(renewed.access_token);
  const revoked = await fetch(meta.revocation_endpoint, { method: "POST", body: new URLSearchParams({ client_id: client.client_id, token: renewed.refresh_token }) });
  assert.equal(revoked.status, 200);
  assert.equal((await fetch(resource, { headers: { Authorization: `Bearer ${renewed.access_token}` } })).status, 401);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: renewed.refresh_token })).status, 400);

  const manual = await (await manage("POST", { name: "CI" }, "/tokens")).json();
  assert.ok(manual.token);
  owner = "bob";
  assert.equal((await fetch(resource, { headers: { Authorization: `Bearer ${manual.token}` } })).status, 401);
  owner = "alice";
  assert.equal((await manage("DELETE", undefined, `/${manual.connection.id}`)).status, 200);
  assert.equal((await fetch(resource, { headers: { Authorization: `Bearer ${manual.token}` } })).status, 401);
  const expires = await (await manage("POST", { name: "expiring" }, "/tokens")).json();
  now += 31 * 24 * 60 * 60 * 1000;
  assert.equal((await fetch(resource, { headers: { Authorization: `Bearer ${expires.token}` } })).status, 401);
  const disabled = await (await manage("POST", { name: "disabled" }, "/tokens")).json();
  await manage("POST", { enabled: false }); await manage("POST", { enabled: true });
  assert.equal((await fetch(resource, { headers: { Authorization: `Bearer ${disabled.token}` } })).status, 401);
});

test("OAuth grants survive restart and plaintext credentials are absent from SQLite", async () => {
  const directory = mkdtempSync(join(tmpdir(), "owb-mcp-"));
  const path = join(directory, "mcp.db");
  const origin = publicOrigin("https://workbench.example.com");
  const opts = { origin, app: () => app, ownerOf: () => "alice" };
  let store = createMcpStore(path);
  try {
    store.setEnabled(app.id, true);
    let oauth = createMcpGateway({ ...opts, store, engineUrl: "http://engine" }).oauth;
    const manual = oauth.manual(app.id, "alice", "CI");
    store.close(); store = createMcpStore(path);
    oauth = createMcpGateway({ ...opts, store, engineUrl: "http://engine" }).oauth;
    assert.equal((await oauth.provider.verifyAccessToken(manual.token)).extra?.appId, app.id);
    for (const file of [path, `${path}-wal`]) {
      try { assert.equal(readFileSync(file).includes(Buffer.from(manual.token)), false); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});


test("remote proxy metadata uses the configured HTTPS origin, ignoring forwarded URL injection", async t => {
  const store = createMcpStore(":memory:"); t.after(() => store.close());
  const gateway = createMcpGateway({ store, origin: publicOrigin("https://workbench.example.com"), engineUrl: "http://engine", app: () => app, ownerOf: () => "alice" });
  const server = createServer(async (req, res) => {
    await gateway.handlePublic(req, res, new URL(req.url!, "http://private-runtime"));
  });
  const internal = await listen(server); t.after(() => close(server));
  const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(`${internal}/.well-known/oauth-authorization-server`, { headers: { Host: "workbench.example.com", "X-Forwarded-Host": "evil.example", "X-Forwarded-Proto": "http" } }, res => {
      let body = ""; res.on("data", chunk => { body += chunk; }); res.on("end", () => resolve({ status: res.statusCode!, body }));
    }); req.on("error", reject); req.end();
  });
  assert.equal(result.status, 200);
  const metadata = JSON.parse(result.body);
  assert.equal(metadata.issuer, "https://workbench.example.com/");
  assert.equal(metadata.authorization_endpoint, "https://workbench.example.com/api/mcp/oauth/authorize");
  assert.doesNotMatch(result.body, /evil|private-runtime/);
});
