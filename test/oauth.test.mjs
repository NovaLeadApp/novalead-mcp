import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { test } from "node:test"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import Provider from "oidc-provider"
import { createDemoBackend } from "../dist/demo-backend.js"
import { createNovaLeadHttpServer } from "../dist/http.js"
import { createOAuthVerifier } from "../dist/upstream.js"

const loopback = "127.0.0.1"
const clientId = "synthetic-public-client"
const introspectionClientId = "synthetic-introspection-client"

async function freePort() {
  const listener = createServer().listen(0, loopback)
  await once(listener, "listening")
  const { port } = listener.address()
  await new Promise((resolve) => listener.close(resolve))
  return port
}

test("Authorization Code with PKCE reaches an MCP tool and revoking the OAuth grant closes it", async () => {
  const mcpPort = await freePort()
  const authPort = await freePort()
  const resource = new URL("http://" + loopback + ":" + mcpPort + "/mcp")
  const issuer = new URL("http://" + loopback + ":" + authPort + "/")
  const redirect = new URL("/callback", resource)
  const secret = randomBytes(32).toString("base64url")
  const credentials = Buffer.from(introspectionClientId + ":" + secret).toString("base64")
  let grantId

  const provider = new Provider(issuer.href, {
    clients: [
      {
        client_id: clientId,
        application_type: "native",
        redirect_uris: [redirect.href],
        token_endpoint_auth_method: "none"
      },
      { client_id: introspectionClientId, client_secret: secret, grant_types: [], response_types: [] }
    ],
    cookies: { keys: [randomBytes(32).toString("hex")] },
    features: {
      devInteractions: { enabled: false },
      introspection: { enabled: true, allowedPolicy: (_ctx, client) => client.clientId === introspectionClientId },
      resourceIndicators: {
        enabled: true,
        getResourceServerInfo: (_ctx, indicator) => {
          assert.equal(indicator, resource.href)
          return { scope: "widget:read", audience: resource.href, accessTokenFormat: "opaque", accessTokenTTL: 60 }
        }
      }
    },
    interactions: { url: (_ctx, interaction) => "/test-interaction/" + interaction.uid },
    pkce: { required: () => true },
    renderError(ctx, output) {
      ctx.body = output
    },
    async findAccount(_ctx, id) {
      return {
        accountId: id,
        async claims() {
          return { sub: id }
        }
      }
    },
    extraTokenClaims() {
      return { grant_id: "synthetic-grant", business_id: "synthetic-business" }
    }
  })
  const callback = provider.callback()
  const issuerServer = createServer((req, res) => {
    if (!req.url.startsWith("/test-interaction/")) return callback(req, res)
    void completeSyntheticInteraction(req, res).catch(() => {
      res.writeHead(500).end()
    })
  }).listen(authPort, loopback)
  await once(issuerServer, "listening")

  async function completeSyntheticInteraction(req, res) {
    const interaction = await provider.interactionDetails(req, res)
    if (interaction.prompt.name === "login") {
      return provider.interactionFinished(
        req,
        res,
        { login: { accountId: "synthetic-owner" } },
        {
          mergeWithLastSubmission: false
        }
      )
    }
    assert.equal(interaction.prompt.name, "consent")
    const grant = new provider.Grant({ accountId: "synthetic-owner", clientId })
    grant.addResourceScope(resource.href, "widget:read")
    grantId = await grant.save()
    return provider.interactionFinished(req, res, { consent: { grantId } }, { mergeWithLastSubmission: true })
  }

  let mcpServer
  let client
  try {
    const metadata = await fetch(new URL("/.well-known/openid-configuration", issuer)).then((response) =>
      response.json()
    )
    const verifyToken = createOAuthVerifier({
      issuer,
      resource,
      introspectionUrl: new URL(metadata.introspection_endpoint),
      credentials
    })
    mcpServer = createNovaLeadHttpServer({ resource, issuer, backend: createDemoBackend(), verifyToken }).listen(
      mcpPort,
      loopback
    )
    await once(mcpServer, "listening")

    const codeVerifier = randomBytes(32).toString("base64url")
    const state = randomBytes(16).toString("hex")
    let next = new URL(metadata.authorization_endpoint)
    next.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect.href,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(codeVerifier).digest("base64url"),
      scope: "widget:read",
      resource: resource.href,
      state
    }).toString()

    const cookies = new Map()
    for (let hop = 0; hop < 10 && next.origin === issuer.origin; hop++) {
      const response = await fetch(next, {
        redirect: "manual",
        headers: { Cookie: [...cookies.values()].join("; ") }
      })
      for (const header of response.headers.getSetCookie()) {
        const name = header.split("=", 1)[0]
        cookies.set(name, header.split(";", 1)[0])
      }
      assert.ok([302, 303].includes(response.status), response.status >= 400 ? await response.text() : next.pathname)
      next = new URL(response.headers.get("location"), next)
    }
    assert.equal(next.origin, redirect.origin)
    assert.equal(next.searchParams.get("state"), state)
    assert.ok(next.searchParams.get("code"), next.searchParams.get("error_description"))
    const tokenResponse = await fetch(metadata.token_endpoint, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: redirect.href,
        code: next.searchParams.get("code"),
        code_verifier: codeVerifier,
        resource: resource.href
      })
    })
    assert.equal(tokenResponse.status, 200)
    const { access_token: token } = await tokenResponse.json()

    client = new Client({ name: "test-oauth-mcp", version: "1.0.0" })
    await client.connect(new StreamableHTTPClientTransport(resource, { authProvider: { token: async () => token } }))
    const result = await client.callTool({ name: "get_workspace_context", arguments: {} })
    assert.equal(result.structuredContent.businessId, "synthetic-business")
    await (await provider.Grant.find(grantId)).destroy()
    await assert.rejects(() => client.callTool({ name: "get_workspace_context", arguments: {} }))
  } finally {
    await client?.close()
    issuerServer.close()
    mcpServer?.close()
  }
})
