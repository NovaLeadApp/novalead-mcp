# Hosted NovaLead bridge contract

The MCP server accepts scoped, short-lived OAuth access tokens. It publishes RFC 9728 metadata and introspects each token at the configured issuer. The issuer response must include the verified subject, resource audience, expiry, client, scope and the NovaLead grant and business identifiers. The NovaLead API owns the underlying grant and resource permissions. An upstream failure closes access.

For each accepted tool call, the server sends `{ tool, input, requestId }` over HTTPS to the configured private bridge. The bearer proof uses HS256 with a dedicated service key. It expires after 20 seconds and binds the exact raw request body hash. The external client's bearer token is kept on the MCP resource boundary.

The receiving bridge verifies the exact issuer, audience, algorithm, expiry, request ID and hash before processing. It consumes the proof identifier once, resolves the grant and business from its own state, checks the current user's role and matches the scope to the tool. Write operations have separate durable idempotency and approval requirements. The authenticated request ID is a trace reference for this call and does not replace the operation's stable request key.

## OAuth issuer

The issuer uses Authorization Code with PKCE S256 and one pre-registered public client. It exposes RFC 8414 discovery and uses the exact MCP URL as the OAuth resource. The cabinet asks the signed-in owner to choose a business and approve `widget:read`. The owner may also opt in to `widget:prepare`.

The cabinet submits its consent receipt in a form POST to the issuer. The issuer validates the cabinet origin and the original OAuth interaction cookie, then redeems the receipt through a separate authenticated bridge. NovaLead records consent and issues one grant per approved interaction. The requester receives an opaque five-minute access token and a rotating refresh token that renews access within a one-hour OAuth grant. NovaLead checks its own grant, the owner's session, business and current permissions on every tool call. Revoking the connection in the cabinet blocks tool calls immediately.

Build both services with `pnpm build`. Start the MCP resource with `pnpm start` and the issuer with `pnpm start:issuer`. Provide settings via the deployment's secret store and run each process behind an HTTPS ingress. The issuer listens on loopback.

With opt-in `widget:prepare`, `prepare_widget_design` returns an owner confirmation link for the selected widget and exact base revision. Reuse its `requestKey` with the same input. `get_widget_design_status` reports its pending, published or expired state. Publication runs in the authenticated NovaLead cabinet. The same confirmation returns its original revision. A changed widget, expired or revoked grant, or an active editor draft stops publication. The synthetic local full-launch tools use demo data.

| Issuer setting | Purpose |
|---|---|
| `MCP_OAUTH_ISSUER` | HTTPS issuer origin |
| `MCP_RESOURCE_URL` | Exact HTTPS MCP endpoint, including its path |
| `MCP_OAUTH_CABINET_ORIGIN` | HTTPS cabinet origin on the same site as the issuer |
| `MCP_OAUTH_CLIENT_ID` | Pre-registered public client ID, shared with the NovaLead backend |
| `MCP_OAUTH_REDIRECT_URI` | Registered HTTPS or loopback callback URI for that client |
| `MCP_OAUTH_INTROSPECTION_CLIENT_ID` | Separate confidential client for the resource server |
| `MCP_OAUTH_INTROSPECTION_CLIENT_SECRET` | Base64url-encoded 32-byte secret for that client |
| `MCP_OAUTH_COOKIE_KEYS` | Comma-separated base64url-encoded 32-byte keys, newest first |
| `MCP_OAUTH_JWKS` | JSON JWKS with operator-generated private RSA keys of 2048 bits or more and unique key IDs |
| `MCP_OAUTH_STATE_REDIS_URL` | Dedicated Redis 7 or later with persistence and no eviction, over TLS or loopback |
| `MCP_NOVALEAD_ISSUER_BRIDGE_URL` | Private HTTPS base URL ending in `/internal/mcp/oauth/v1/` |
| `MCP_OAUTH_ISSUER_PROOF_KEY` | Base64url-encoded 32-byte key shared with NovaLead for this bridge |
| `HOST`, `PORT` | Issuer listener, defaulting to loopback and 3189 |

Use the discovered introspection endpoint in `MCP_OAUTH_INTROSPECTION_URL` and encode the confidential client's `id:secret` as base64 for `MCP_OAUTH_INTROSPECTION_BASIC`. Match the configured issuer and resource URLs across the two processes. Register the canonical cabinet, for example `https://novalead.ru`, and an issuer within the same site so the browser sends its interaction cookie on the cabinet's form submission. Preserve the canonical Host header, and keep both NovaLead bridge paths behind the private ingress. Store the issuer proof key, tool bridge proof key and cabinet consent key as distinct credentials.

For a pre-registered Codex client, configure its URL and public client ID with `codex mcp add novalead --url https://mcp.example.com/mcp --oauth-client-id YOUR_CLIENT_ID`. Register the callback printed by Codex and match the configured listener port. Use `codex mcp login novalead` to open the cabinet consent screen.

In containers, use an explicit bind address on a private network and publish only the HTTPS proxy. Pass secrets at runtime. Start the server and issuer as separate processes and use a persisted Redis database for the issuer.

CI runs the OAuth round trip and token replay regression with an isolated Redis service. The public repository uses synthetic cabinet and workspace fixtures. The official MCP client registration and real-workspace smoke test are part of the service rollout.
