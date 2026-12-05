# Hosted NovaLead bridge contract

The MCP server accepts scoped, short-lived OAuth access tokens. It publishes RFC 9728 metadata and introspects each token at the configured issuer. The issuer response must include the verified subject, resource audience, expiry, client, scope and the NovaLead grant and business identifiers. The NovaLead API owns the underlying grant and resource permissions. An upstream failure closes access.

For each accepted tool call, the server sends `{ tool, input, requestId }` over HTTPS to the configured private bridge. The bearer proof uses HS256 with a dedicated service key. It expires after 20 seconds and binds the exact raw request body hash. The external client's bearer token is kept on the MCP resource boundary.

The receiving bridge verifies the exact issuer, audience, algorithm, expiry, request ID and hash before processing. It consumes the proof identifier once, resolves the grant and business from its own state, checks the current user's role and matches the scope to the tool. Write operations have separate durable idempotency and approval requirements. The authenticated request ID is a trace reference for this call and does not replace the operation's stable request key.

The demo proves the wire contract and tool lifecycle with synthetic data. Provisioning OAuth client registration, managing consent, deploying the protected bridge and exercising it against a real workspace are separate stages of the official deployment.
