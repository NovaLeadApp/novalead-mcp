import { createHash, createHmac, randomUUID } from "node:crypto"
import { z } from "zod"
import { boundedJson } from "./upstream.js"

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const approval = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("denied") }),
  z.strictObject({
    decision: z.literal("approved"), accountId: identifier, businessId: identifier, grantId: identifier,
    scopes: z.tuple([z.literal("widget:read"), z.literal("widget:prepare")]).optional()
  })
])

export type NovaLeadApproval = z.infer<typeof approval>
export type IssuerGateway = {
  open(interactionId: string, clientId: string): Promise<{ consentUrl: string }>
  redeem(interactionId: string, clientId: string, receipt: string): Promise<NovaLeadApproval>
}

export function createIssuerGateway(base: URL, signingKey: Buffer, fetcher: typeof fetch = fetch): IssuerGateway {
  async function send(action: "open" | "redeem", input: { interactionId: string; clientId: string; receipt?: string }) {
    const requestId = randomUUID()
    const body = JSON.stringify({ ...input, requestId })
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ typ: "JWT", alg: "HS256" })).toString("base64url")
    const payload = Buffer.from(JSON.stringify({
      action, iss: "novalead-mcp-issuer", aud: "novalead-mcp-issuer-v1",
      bodyHash: createHash("sha256").update(body).digest("base64url"),
      jti: requestId, iat: now, exp: now + 20
    })).toString("base64url")
    const signed = header + "." + payload
    const proof = signed + "." + createHmac("sha256", signingKey).update(signed).digest("base64url")
    const result = await fetcher(new URL(action, base), {
      method: "POST",
      headers: { Authorization: "Bearer " + proof, "Content-Type": "application/json", Accept: "application/json" },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(6000)
    })
    if (!result.ok) {
      await result.body?.cancel()
      throw new Error("NovaLead authorization request rejected")
    }
    return boundedJson(result)
  }

  return {
    async open(interactionId, clientId) {
      const result = await send("open", { interactionId, clientId })
      return z.strictObject({ consentUrl: z.url().max(2048) }).parse(result)
    },
    async redeem(interactionId, clientId, receipt) {
      return approval.parse(await send("redeem", { interactionId, clientId, receipt }))
    }
  }
}
