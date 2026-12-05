import { createPrivateKey } from "node:crypto"
import { Redis } from "ioredis"
import type { Configuration } from "oidc-provider"
import { z } from "zod"
import { createIssuerGateway } from "./issuer-gateway.js"
import { redisIssuerAdapter } from "./issuer-state.js"
import { createNovaLeadIssuer } from "./issuer.js"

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

const issuer = httpsUrl("MCP_OAUTH_ISSUER")
const cabinet = httpsUrl("MCP_OAUTH_CABINET_ORIGIN")
const resource = httpsUrl("MCP_RESOURCE_URL")
const bridge = httpsUrl("MCP_NOVALEAD_ISSUER_BRIDGE_URL")
if (issuer.pathname !== "/" || cabinet.pathname !== "/") throw new Error("Issuer and cabinet must use origin URLs")
if (bridge.pathname !== "/internal/mcp/oauth/v1/") throw new Error("Invalid NovaLead issuer bridge path")

const redirectUri = new URL(env("MCP_OAUTH_REDIRECT_URI"))
const loopback = ["127.0.0.1", "[::1]", "localhost"]
if (
  redirectUri.username || redirectUri.password || redirectUri.hash ||
  (redirectUri.protocol !== "https:" && !(redirectUri.protocol === "http:" && loopback.includes(redirectUri.hostname)))
) throw new Error("The registered callback must use HTTPS or HTTP on loopback")

const secretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const clientSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
const clientId = clientSchema.parse(env("MCP_OAUTH_CLIENT_ID"))
const introspectionId = clientSchema.parse(env("MCP_OAUTH_INTROSPECTION_CLIENT_ID"))
const introspectionSecret = secretSchema.parse(env("MCP_OAUTH_INTROSPECTION_CLIENT_SECRET"))
const signingKey = secretSchema.parse(env("MCP_OAUTH_ISSUER_PROOF_KEY"))
const cookieKeys = z.array(secretSchema).min(1).max(5).parse(env("MCP_OAUTH_COOKIE_KEYS").split(","))
if (clientId === introspectionId || new Set([signingKey, introspectionSecret, ...cookieKeys]).size !== cookieKeys.length + 2) {
  throw new Error("OAuth clients and credentials must be distinct")
}
const jwks = parseSigningKeys(env("MCP_OAUTH_JWKS"))

const redisUrl = new URL(env("MCP_OAUTH_STATE_REDIS_URL"))
if (redisUrl.protocol !== "rediss:" && !(redisUrl.protocol === "redis:" && loopback.includes(redisUrl.hostname))) {
  throw new Error("OAuth Redis must use TLS or be on loopback")
}
const port = z.coerce.number().int().min(1).max(65535).parse(process.env.PORT ?? "3189")
const redis = new Redis(redisUrl.href, {
  lazyConnect: true,
  connectTimeout: 5000,
  commandTimeout: 3000,
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false
})
redis.on("error", () => process.stderr.write('{"event":"mcp_issuer_redis_error"}\n'))
try {
  await redis.connect()
} catch {
  redis.disconnect()
  throw new Error("OAuth state storage is unavailable")
}

const { server } = createNovaLeadIssuer({
  issuer, resource, cabinet, redirectUri, clientId, introspectionId, introspectionSecret, cookieKeys, jwks,
  adapter: redisIssuerAdapter(redis, "novalead:mcp:issuer:" + issuer.host),
  gateway: createIssuerGateway(bridge, Buffer.from(signingKey, "base64url"))
})

server.listen(port, process.env.HOST ?? "127.0.0.1")
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close(() => redis.disconnect())
    setTimeout(() => server.closeAllConnections(), 10_000).unref()
  })
}

function parseSigningKeys(value: string): NonNullable<Configuration["jwks"]> {
  try {
    const component = z.string().regex(/^[A-Za-z0-9_-]+$/)
    const signingKey = z.object({
      kty: z.literal("RSA"),
      kid: z.string().min(1).max(128),
      use: z.literal("sig").optional(),
      n: component, e: component, d: component, p: component, q: component, dp: component, dq: component, qi: component
    })
    const jwks = z.object({ keys: z.array(signingKey).min(1).max(5) }).parse(JSON.parse(value))
    const keyIds = new Set<string>()
    for (const key of jwks.keys) {
      if (keyIds.has(key.kid)) throw new Error()
      const privateKey = createPrivateKey({ key, format: "jwk" })
      if ((privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error()
      keyIds.add(key.kid)
    }
    return jwks
  } catch {
    throw new Error("MCP_OAUTH_JWKS must contain RSA signing keys with unique key IDs and at least 2048 bits")
  }
}
