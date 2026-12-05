import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import Provider, { errors, interactionPolicy } from "oidc-provider"
import type { AdapterFactory, Configuration } from "oidc-provider"
import { z } from "zod"
import type { IssuerGateway, NovaLeadApproval } from "./issuer-gateway.js"

type IssuerOptions = {
  issuer: URL
  resource: URL
  cabinet: URL
  redirectUri: URL
  clientId: string
  introspectionId: string
  introspectionSecret: string
  cookieKeys: string[]
  jwks: NonNullable<Configuration["jwks"]>
  adapter: AdapterFactory
  gateway: IssuerGateway
}

const scope = "widget:read"
const interactionPath = /^\/interaction\/([A-Za-z0-9_-]{16,128})(\/complete)?$/
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const encodedIdentity = z.tuple([id, id, id])
const stateId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function createNovaLeadIssuer(options: IssuerOptions) {
  const { issuer, resource, cabinet, clientId, introspectionId, gateway } = options
  const { Prompt, Check, base } = interactionPolicy
  const policy = base()
  policy.add(new Prompt({ name: "novalead_consent", requestable: false }, new Check(
    "novalead_owner_confirmation", "NovaLead business confirmation is required",
    ctx => ctx.oidc.result?.novalead_consent === undefined
  )), 0)

  const provider = new Provider(issuer.href, {
    adapter: options.adapter,
    jwks: options.jwks,
    cookies: { keys: options.cookieKeys },
    ttl: { AccessToken: 300, AuthorizationCode: 60, Grant: 3600, Interaction: 600, RefreshToken: 3600, Session: 3600 },
    clients: [
      {
        client_id: clientId, application_type: "native", redirect_uris: [options.redirectUri.href],
        token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"]
      },
      {
        client_id: introspectionId, client_secret: options.introspectionSecret,
        grant_types: [], response_types: [], token_endpoint_auth_method: "client_secret_basic"
      }
    ],
    features: {
      devInteractions: { enabled: false },
      introspection: { enabled: true, allowedPolicy: (_ctx, client) => client.clientId === introspectionId },
      resourceIndicators: {
        enabled: true,
        getResourceServerInfo: (_ctx, indicator, client) => {
          if (indicator !== resource.href || client.clientId !== clientId) throw new errors.InvalidTarget("Unregistered resource")
          return { scope: scope + " widget:prepare", audience: resource.href, accessTokenFormat: "opaque", accessTokenTTL: 300 }
        }
      }
    },
    interactions: { policy, url: (_ctx, interaction) => "/interaction/" + interaction.uid },
    pkce: { required: () => true },
    issueRefreshToken: (_ctx, client) => client.clientId === clientId,
    renderError(ctx) {
      ctx.type = "text/plain"
      ctx.body = "The authorization request could not be completed. Start again from your MCP client."
    },
    async findAccount(_ctx, accountId) {
      if (!decodeIdentity(accountId)) return undefined
      return { accountId, async claims() { return { sub: accountId } } }
    },
    extraTokenClaims(_ctx, token) {
      const account = decodeIdentity("accountId" in token ? token.accountId : undefined)
      if (!account) return {}
      const [accountId, businessId, grantId] = account
      return { novalead_account_id: accountId, business_id: businessId, grant_id: grantId }
    }
  })
  const secure = issuer.protocol === "https:"
  provider.proxy = secure
  provider.on("server_error", () => process.stderr.write('{"event":"mcp_issuer_server_error"}\n'))
  const callback = provider.callback()
  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Referrer-Policy", "no-referrer")
    res.setHeader("X-Content-Type-Options", "nosniff")
    if (req.url === "/healthz" && req.method === "GET") return reply(res, 200, "ok")
    if (req.headers.host !== issuer.host) return reply(res, 403, "Invalid host")
    if (secure) {
      req.headers["x-forwarded-host"] = issuer.host
      req.headers["x-forwarded-proto"] = "https"
    }
    const match = interactionPath.exec(req.url ?? "")
    const interactionId = match?.[1]
    if (!interactionId) {
      void callback(req, res)
      return
    }
    void handleInteraction(req, res, interactionId, match[2] !== undefined).catch(() => {
      if (res.headersSent) res.destroy()
      else reply(res, 400, "The authorization request could not be completed. Start again from your MCP client.")
    })
  })

  async function handleInteraction(req: IncomingMessage, res: ServerResponse, interactionId: string, complete: boolean) {
    if ((!complete && req.method !== "GET") || (complete && req.method !== "POST")) return reply(res, 405, "Invalid method")
    if (complete && req.headers.origin !== cabinet.origin) return reply(res, 403, "Invalid origin")

    const interaction = await provider.interactionDetails(req, res)
    if (interaction.uid !== interactionId || interaction.params.client_id !== clientId) return reply(res, 404, "Invalid interaction")
    if (!complete) {
      const result = await gateway.open(interactionId, clientId)
      const consent = new URL(result.consentUrl)
      if (
        consent.origin !== cabinet.origin || consent.pathname !== "/developers/mcp/authorize" ||
        consent.username || consent.password || consent.hash ||
        [...consent.searchParams.keys()].length !== 1 || !stateId.test(consent.searchParams.get("request") ?? "")
      ) throw new Error("Unexpected NovaLead consent URL")
      res.writeHead(303, { Location: consent.href }).end()
      return
    }

    const receipt = await readReceipt(req)
    const result = await gateway.redeem(interactionId, clientId, receipt)
    if (result.decision === "denied") {
      await provider.interactionFinished(req, res, { error: "access_denied" }, { mergeWithLastSubmission: false })
      return
    }
    const accountId = encodeIdentity(result)
    const grant = new provider.Grant({ accountId, clientId })
    grant.addResourceScope(resource.href, result.scopes?.join(" ") ?? scope)
    if (!result.scopes?.includes("widget:prepare")) grant.rejectResourceScope(resource.href, "widget:prepare")
    await provider.interactionFinished(req, res, {
      novalead_consent: {},
      login: { accountId, remember: false },
      consent: { grantId: await grant.save() }
    }, { mergeWithLastSubmission: false })
  }

  return { server, provider }
}

function encodeIdentity(value: Extract<NovaLeadApproval, { decision: "approved" }>) {
  return Buffer.from(JSON.stringify([value.accountId, value.businessId, value.grantId])).toString("base64url")
}

function decodeIdentity(value: string | undefined) {
  if (!value || value.length > 560 || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  try {
    const parsed = encodedIdentity.safeParse(JSON.parse(Buffer.from(value, "base64url").toString("utf8")))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

async function readReceipt(req: IncomingMessage) {
  if (!req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")) throw new Error("Invalid body type")
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    bytes += chunk.length
    if (bytes > 2048) throw new Error("Invalid body length")
    chunks.push(chunk)
  }
  const fields = new URLSearchParams(Buffer.concat(chunks).toString("utf8"))
  const value = fields.get("receipt")
  if ([...fields.keys()].length !== 1 || !value || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error("Invalid receipt")
  return value
}

function reply(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" })
  res.end(message)
}
