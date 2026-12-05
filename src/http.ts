import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { toNodeHandler } from "@modelcontextprotocol/node"
import type { AuthInfo } from "@modelcontextprotocol/server"
import type { Backend, Principal, ToolName } from "./contract.js"
import { tools } from "./contract.js"
import { createNovaLeadMcp } from "./mcp.js"

export type VerifyToken = (token: string) => Promise<{ principal: Principal; expiresAt: number } | null>

type Options = {
  resource: URL
  issuer?: URL
  backend: Backend
  verifyToken: VerifyToken
  allowedOrigins?: readonly string[]
  enabledTools?: readonly ToolName[]
  reportFailure?: (requestId: string) => void
}

const bearerPattern = /^Bearer ([A-Za-z0-9._~+/-]{1,2048}={0,2})$/i

export function createNovaLeadHttpServer(options: Options) {
  const { resource, issuer, backend, verifyToken, allowedOrigins = [], reportFailure } = options
  const metadataPath = "/.well-known/oauth-protected-resource" + (resource.pathname === "/" ? "" : resource.pathname)
  const metadataUrl = new URL(metadataPath, resource.origin).href
  const enabledTools = options.enabledTools ?? (Object.keys(tools) as ToolName[])
  const mcp = createNovaLeadMcp(backend, enabledTools, reportFailure)
  const handle = toNodeHandler(mcp, { maxRequestBodySize: 64 * 1024 })
  let inFlight = 0

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, maxHeaderSize: 16_384 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    if (req.url === "/healthz" && req.method === "GET") return reply(res, 200, { ok: true })
    if (req.headers.host !== resource.host) return reply(res, 403, { error: "invalid_host" })
    const origin = req.headers.origin
    if (origin && !allowedOrigins.includes(origin)) return reply(res, 403, { error: "invalid_origin" })
    if (issuer && req.url === metadataPath && req.method === "GET") {
      return reply(res, 200, {
        resource: resource.href,
        authorization_servers: [issuer.href],
        bearer_methods_supported: ["header"],
        scopes_supported: [...new Set(enabledTools.map((name) => tools[name].scope))]
      })
    }
    if (req.url !== resource.pathname) return reply(res, 404, { error: "not_found" })
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST")
      return reply(res, 405, { error: "method_not_allowed" })
    }

    const token = bearerPattern.exec(req.headers.authorization ?? "")?.[1]
    if (!token) return challenge(res, issuer ? metadataUrl : undefined)
    if (inFlight >= 64) {
      res.setHeader("Retry-After", "1")
      return reply(res, 503, { error: "temporarily_unavailable" })
    }

    inFlight++
    void dispatch(req, res, token)
      .catch(() => {
        if (!res.headersSent) reply(res, 503, { error: "temporarily_unavailable" })
        else res.destroy()
      })
      .finally(() => {
        inFlight--
      })
  })

  async function dispatch(req: IncomingMessage, res: ServerResponse, token: string) {
    const verified = await verifyToken(token)
    if (!verified || verified.expiresAt <= Math.floor(Date.now() / 1000)) {
      return challenge(res, issuer ? metadataUrl : undefined, true)
    }
    const { principal, expiresAt } = verified
    const auth: AuthInfo = {
      token,
      clientId: principal.clientId,
      scopes: principal.scopes,
      expiresAt,
      resource,
      resourceMetadataUrl: issuer ? metadataUrl : undefined,
      extra: { principal }
    }
    await handle(Object.assign(req, { auth }), res)
  }

  server.on("close", () => {
    void mcp.close()
  })
  return server
}

function challenge(res: ServerResponse, metadataUrl?: string, invalid = false) {
  const parameters = ['realm="NovaLead"']
  if (metadataUrl) parameters.push('resource_metadata="' + metadataUrl + '"')
  if (invalid) parameters.push('error="invalid_token"')
  res.setHeader("WWW-Authenticate", "Bearer " + parameters.join(", "))
  reply(res, 401, { error: invalid ? "invalid_token" : "authentication_required" })
}

function reply(res: ServerResponse, status: number, data: object) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(data))
}
