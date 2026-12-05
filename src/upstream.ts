import { createHash, createHmac } from "node:crypto"
import { z } from "zod"
import type { Backend } from "./contract.js"
import { principalSchema, ToolFailure, tools } from "./contract.js"
import type { VerifyToken } from "./http.js"

const authorization = z.object({
  active: z.literal(true),
  iss: z.string(),
  aud: z.union([z.string(), z.tuple([z.string()])]),
  exp: z.number().int().positive(),
  sub: z.string(),
  novalead_account_id: z.string().optional(),
  client_id: z.string(),
  grant_id: z.string(),
  business_id: z.string(),
  scope: z.string().max(512),
  token_type: z.string().optional(),
  cnf: z.unknown().optional()
})

export function createOAuthVerifier(
  config: {
    introspectionUrl: URL
    issuer: URL
    resource: URL
    credentials: string
  },
  fetcher: typeof fetch = fetch
): VerifyToken {
  return async (token) => {
    const response = await fetcher(config.introspectionUrl, {
      method: "POST",
      headers: {
        Authorization: "Basic " + config.credentials,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json"
      },
      body: new URLSearchParams({ token, token_type_hint: "access_token" }),
      redirect: "error",
      signal: AbortSignal.timeout(3000)
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new ToolFailure("UNAVAILABLE")
    }
    const result = authorization.safeParse(await boundedJson(response))
    if (!result.success) return null
    const grant = result.data
    const audience = typeof grant.aud === "string" ? grant.aud : grant.aud[0]
    if (
      grant.iss !== config.issuer.href ||
      audience !== config.resource.href ||
      (grant.token_type !== undefined && grant.token_type.toLowerCase() !== "bearer") ||
      grant.cnf !== undefined
    )
      return null
    const principal = principalSchema.safeParse({
      grantId: grant.grant_id,
      accountId: grant.novalead_account_id ?? grant.sub,
      businessId: grant.business_id,
      clientId: grant.client_id,
      scopes: Array.from(new Set(grant.scope.split(/\s+/).filter(Boolean)))
    })
    return principal.success ? { principal: principal.data, expiresAt: grant.exp } : null
  }
}

export function createRemoteBackend(
  config: {
    url: URL
    signingKey: Buffer
  },
  fetcher: typeof fetch = fetch
): Backend {
  return {
    async execute(name, input, principal, requestId) {
      if (!principal.scopes.includes(tools[name].scope)) throw new ToolFailure("SCOPE_REQUIRED")
      const body = JSON.stringify({ tool: name, input, requestId })
      const now = Math.floor(Date.now() / 1000)
      const payload = {
        iss: "novalead-mcp",
        aud: "novalead-mcp-bridge-v1",
        sub: principal.accountId,
        grantId: principal.grantId,
        businessId: principal.businessId,
        clientId: principal.clientId,
        scope: tools[name].scope,
        bodyHash: createHash("sha256").update(body).digest("base64url"),
        iat: now,
        exp: now + 20,
        jti: requestId
      }
      const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "HS256" })).toString("base64url")
      const claims = Buffer.from(JSON.stringify(payload)).toString("base64url")
      const signed = header + "." + claims
      const proof = signed + "." + createHmac("sha256", config.signingKey).update(signed).digest("base64url")
      const response = await fetcher(config.url, {
        method: "POST",
        headers: { Authorization: "Bearer " + proof, "Content-Type": "application/json", Accept: "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(8000)
      })
      if (response.ok) return boundedJson(response)
      await response.body?.cancel()
      if (response.status === 401 || response.status === 403) throw new ToolFailure("SCOPE_REQUIRED")
      if (response.status === 404) throw new ToolFailure("NOT_FOUND")
      if (response.status === 409) throw new ToolFailure("CONFLICT")
      throw new ToolFailure("UNAVAILABLE")
    }
  }
}

export async function boundedJson(response: Response): Promise<unknown> {
  const maxBytes = 128 * 1024
  const stream = response.body
  if (!stream || !response.headers.get("content-type")?.startsWith("application/json")) {
    await stream?.cancel()
    throw new ToolFailure("UNAVAILABLE")
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.byteLength
    if (size > maxBytes) throw new ToolFailure("UNAVAILABLE")
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}
