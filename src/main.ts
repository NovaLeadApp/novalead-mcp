import { createNovaLeadHttpServer } from "./http.js"
import { createOAuthVerifier, createRemoteBackend } from "./upstream.js"

function env(name: string) {
  const value = process.env[name]
  if (!value) throw new Error("Missing required setting: " + name)
  return value
}

function httpsUrl(name: string) {
  const url = new URL(env(name))
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(name + " must be an HTTPS URL without user info, query or fragment")
  }
  return url
}

const resource = httpsUrl("MCP_RESOURCE_URL")
const issuer = httpsUrl("MCP_OAUTH_ISSUER")
const introspectionUrl = httpsUrl("MCP_OAUTH_INTROSPECTION_URL")
if (issuer.origin !== introspectionUrl.origin) throw new Error("Introspection must use the configured issuer origin")
const url = httpsUrl("MCP_NOVALEAD_BRIDGE_URL")
const credentials = env("MCP_OAUTH_INTROSPECTION_BASIC")
const keyText = env("MCP_NOVALEAD_BRIDGE_SIGNING_KEY")
if (!/^[A-Za-z0-9_-]{43}$/.test(keyText)) throw new Error("Bridge signing key must be 32 bytes encoded as base64url")
const signingKey = Buffer.from(keyText, "base64url")
const port = Number(process.env.PORT ?? "3188")
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port")

const server = createNovaLeadHttpServer({
  resource,
  issuer,
  enabledTools: ["get_workspace_context", "get_widget_installation", "prepare_widget_design", "get_widget_design_status"],
  backend: createRemoteBackend({ url, signingKey }),
  verifyToken: createOAuthVerifier({ introspectionUrl, issuer, resource, credentials }),
  reportFailure: (requestId) => process.stderr.write(JSON.stringify({ event: "mcp_tool_failed", requestId }) + "\n")
})

server.listen(port, process.env.HOST ?? "127.0.0.1")
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close()
    setTimeout(() => server.closeAllConnections(), 10_000).unref()
  })
}
