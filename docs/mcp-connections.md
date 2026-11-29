# Connect an app over MCP

Open Workbench hosts an independent MCP endpoint for each installed engine app.
Only tools explicitly declared in the app manifest are exposed, along with any
MCP Apps UI resources those tools reference. Entity CRUD permissions do not
publish tools. File-based apps that aggregate third-party MCP servers are not
re-exported by this gateway.

Everything runs on your own instance: accounts, OAuth consent, client registration,
grants and tokens. No central Open Workbench service or external identity provider
is required. Existing `AuthProvider` implementations remain responsible for login.

## Local use

For development, run the usual `npm run dev` stack and open
`http://localhost:5173`. This is the default `MCP_PUBLIC_URL` for the runtime.
Docker Compose defaults to `http://localhost:8788`; open that exact origin, including
the port. If you change `WEB_PORT`, set `MCP_PUBLIC_URL` to match.

1. Sign in, open an installed app, and select **Connect**.
2. Enable MCP access. It starts disabled for every app.
3. Copy the Claude Code command shown in that tab, for example:

   ```sh
   claude mcp add --transport http workouts http://localhost:8788/api/apps/workouts/mcp
   ```

4. Open Claude Code, run `/mcp`, and authenticate the new server.
5. In the browser, sign in to this instance and approve access to the named app.
   Check the client name, return address and tools before approving.

The URL must match the instance's configured origin. Use `MCP_PUBLIC_URL` if you
prefer `127.0.0.1` over `localhost` or use another local port. HTTP is accepted only
for loopback origins; remote installations require HTTPS. The local HTTP option
is intended for native clients on the same machine, not for public hosting.

## Raspberry Pi and other remote hosts

Set the runtime environment before starting or recreating the container:

```dotenv
MCP_PUBLIC_URL=https://workbench.example.com
```

Use the browser-facing web origin, not the private runtime or engine address,
without a path, query, fragment or embedded credentials. Serve the
web container behind your usual TLS reverse proxy. Forward all paths, including
`/.well-known/*`, `/api/*` and `/mcp/authorize`. Preserve the public `Host` (including
non-default port) and set `X-Forwarded-Proto: https` at the trusted outer proxy.
Disable response buffering for `/api/` and allow a five-minute read timeout. The
shipped web Nginx configuration already routes discovery and API traffic to the
runtime without buffering API responses. Keep the engine and runtime ports private;
only the web frontend needs to be reachable. A proxy that intercepts requests with
its own login can block MCP discovery; MCP paths must reach the app's OAuth flow.

For the prebuilt-image deployment, add `MCP_PUBLIC_URL` to the runtime's `.env`
(the existing `env_file` passes it into the container), then recreate the runtime.
The default local URL cannot identify an externally hosted instance automatically.
We deliberately do not infer public URLs from arbitrary forwarded headers.

Use the same Connect tab and command from another computer. The OAuth callback on
`localhost` belongs to **Claude Code on that computer**, not to the Pi. You do not
need to expose a callback port on your Pi. Hosted/cloud MCP clients cannot reach
your computer's localhost server; they need a reachable HTTPS installation.

If a browser-based MCP client sends an Origin header from another website, add its
exact trusted origin to `MCP_ALLOWED_ORIGINS` (comma-separated). Native Claude Code
connections normally send no Origin header and need no allowlist entry. Management
and consent requests always require the workbench UI's own origin.

## Connections and tokens

OAuth uses SDK authorization/token/registration/revocation handlers, S256 PKCE,
app-specific resource indicators and one-use authorization codes (60 seconds).
Access tokens last one hour; grants and refresh tokens expire after 30 days without
sliding extension. Refresh tokens rotate on every exchange; reuse revokes the
connection. Public-client registration (`token_endpoint_auth_method=none`) supports
HTTPS redirects and loopback HTTP callbacks. Client metadata URL fetching and
confidential clients are not implemented; clients can use dynamic registration.

A connection can use all current and future declared tools of its one app,
including mutations. It cannot use another app, administer the instance, run a
build or spend credits through the chat API. All MCP requests check the credential,
app binding, current owner and app-sharing setting. The engine independently rejects
requests for inactive apps. Re-enabling an inactive app restores otherwise valid
connections; disabling **MCP access** revokes connections permanently.

The Connect tab lists connections and their expiry. Revoke one connection to block
its access and refresh tokens immediately, or disable MCP access to revoke all.
Revocation does not undo an operation that has already started.

For scripts, create a named app token in **App tokens for scripts**. It is displayed
once and expires after 30 days. Send `Authorization: Bearer <token>` on MCP requests.
Keep it in a secret/environment variable, not in a checked-in config. Use browser
OAuth for interactive Claude Code sessions. Manual tokens are never accepted as
workbench login credentials.

Persist `mcp.db` next to `auth.db` and `ownership.db` (or set `MCP_DB_PATH`). Bearer
tokens, refresh tokens, authorization codes and consent secrets are stored only as
hashes; changing `MCP_PUBLIC_URL` invalidates the old resource URLs, so reconnect
clients after changing domains. Back up the database with the other runtime state.
The gateway is stateless at the MCP transport layer; OAuth state is installation-local.

The SDK applies rate limits to public OAuth endpoints. Registration is intentionally
limited; requests behind the same runtime proxy share the proxy's limiter bucket.
The gateway caps MCP request bodies at 1 MiB and upstream requests at five minutes.

## Protocol and verification

Resource discovery: `/.well-known/oauth-protected-resource/api/apps/{id}/mcp`.
Authorization server discovery: `/.well-known/oauth-authorization-server`.
OAuth endpoints: `/api/mcp/oauth/{authorize,token,register,revoke}`.
Public app transport: `/api/apps/{id}/mcp` (Streamable HTTP).

The gateway forwards protocol content, tool metadata, structured results and UI
resources, stripping client cookies and bearer credentials before talking to the
private engine. Discovery advertises only the configured canonical origin. The
standard OAuth resource parameter is required for authorization and token exchange.

Run the protocol and security tests with:

```sh
node --import tsx --test apps/runtime/mcp-gateway.test.ts
```

References: [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
and [Claude Code MCP setup](https://code.claude.com/docs/en/mcp).
