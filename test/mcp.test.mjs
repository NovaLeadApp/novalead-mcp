import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:net"
import { before, after, test } from "node:test"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { scopes } from "../dist/contract.js"
import { createDemoBackend } from "../dist/demo-backend.js"
import { createNovaLeadHttpServer } from "../dist/http.js"
import { createOAuthVerifier, createRemoteBackend } from "../dist/upstream.js"

const resourceHost = "127.0.0.1"
const owner = {
  grantId: "grant-a",
  businessId: "business-a",
  accountId: "owner-a",
  clientId: "local-tests",
  scopes: [...scopes]
}
const tokens = new Map([
  ["test-owner", owner],
  ["test-reader", { ...owner, grantId: "read-a", scopes: ["widget:read"] }],
  ["test-other", { ...owner, businessId: "business-b", grantId: "grant-b", accountId: "owner-b" }]
])
let resource
let server

before(async () => {
  const available = createServer().listen(0, resourceHost)
  await once(available, "listening")
  const { port } = available.address()
  await new Promise((resolve) => available.close(resolve))
  resource = new URL("http://" + resourceHost + ":" + port + "/mcp")
  server = createNovaLeadHttpServer({
    resource,
    issuer: new URL("https://auth.example.invalid/"),
    backend: createDemoBackend(),
    async verifyToken(token) {
      const principal = tokens.get(token)
      return principal ? { principal, expiresAt: Math.floor(Date.now() / 1000) + 60 } : null
    }
  }).listen(port, resourceHost)
  await once(server, "listening")
})
after(() => server?.close())

async function clientFor(token) {
  const client = new Client({ name: "novalead-test", version: "1.0.0" })
  const transport = new StreamableHTTPClientTransport(resource, {
    authProvider: { token: async () => token }
  })
  await client.connect(transport)
  return client
}

const settings = {
  title: "Test shop",
  greeting: "How can we help?",
  language: "en",
  primaryColor: "#4F46E5",
  allowedOrigins: ["https://shop.example.invalid"],
  identityMode: "both"
}

test("auth discovery publishes the exact resource and challenges unauthenticated calls", async () => {
  const rejected = await fetch(resource, { method: "POST" })
  assert.equal(rejected.status, 401)
  const metadata = new URL("/.well-known/oauth-protected-resource/mcp", resource)
  assert.ok(rejected.headers.get("www-authenticate").includes(metadata.href))
  const result = await fetch(metadata)
  assert.equal(result.status, 200)
  assert.equal((await result.json()).resource, resource.href)
})

test("a read-only client gets only read tools and a revoked token cannot reconnect", async () => {
  const client = await clientFor("test-reader")
  try {
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), [
      "get_widget_installation",
      "get_widget_launch_status",
      "get_workspace_context"
    ])
    const result = await client.callTool({ name: "get_workspace_context", arguments: {} })
    assert.equal(result.structuredContent.businessId, "business-a")
    tokens.delete("test-reader")
    await assert.rejects(() => client.callTool({ name: "get_workspace_context", arguments: {} }))
  } finally {
    await client.close()
  }
})

test("prepare, test, apply and get installation with isolated businesses and stable receipts", async () => {
  const client = await clientFor("test-owner")
  const other = await clientFor("test-other")
  const call = (name, args) => client.callTool({ name, arguments: args })
  const input = {
    requestKey: "prepare-1",
    mode: "embed",
    websiteUrl: "https://shop.example.invalid/contact",
    settings
  }
  try {
    const prepared = (await call("prepare_widget_launch", input)).structuredContent
    assert.ok(prepared.operationId)
    assert.deepEqual((await call("prepare_widget_launch", input)).structuredContent, prepared)
    const altered = await call("prepare_widget_launch", { ...input, settings: { ...settings, title: "Different" } })
    assert.equal(altered.isError, true)
    const foreign = await other.callTool({
      name: "get_widget_launch_status",
      arguments: { operationId: prepared.operationId }
    })
    assert.equal(foreign.isError, true)

    const args = { operationId: prepared.operationId, expectedRevision: prepared.revision }
    const beforeTest = await call("apply_widget_launch", { ...args, requestKey: "apply-1" })
    assert.equal(beforeTest.isError, true)
    const tested = await call("test_widget_launch", { ...args, requestKey: "test-1", questions: ["What do you sell?"] })
    assert.equal(tested.structuredContent.nextAction, "apply")
    const applied = (await call("apply_widget_launch", { ...args, requestKey: "apply-1" })).structuredContent
    assert.deepEqual((await call("apply_widget_launch", { ...args, requestKey: "apply-1" })).structuredContent, applied)
    const installationId = applied.installationId
    const embed = await call("get_widget_installation", { installationId, mode: "embed" })
    assert.ok(embed.structuredContent.loaderUrl.endsWith(installationId))
    assert.ok(embed.structuredContent.embedCode.includes(embed.structuredContent.loaderUrl))
    const custom = await call("get_widget_installation", { installationId, mode: "custom_chat" })
    assert.ok(custom.structuredContent.apiBaseUrl.endsWith(installationId))
    const check = await call("check_widget_installation", { installationId, websiteUrl: input.websiteUrl })
    assert.equal(check.structuredContent.originAllowed, true)
    assert.equal(check.structuredContent.browserVerified, null)
  } finally {
    await Promise.all([client.close(), other.close()])
  }
})

test("OAuth introspection binds the principal to the configured issuer and MCP audience", async () => {
  const issuer = new URL("https://auth.example.invalid/")
  const config = {
    issuer,
    resource: new URL("https://mcp.example.invalid/mcp"),
    introspectionUrl: new URL("introspect", issuer),
    credentials: "synthetic"
  }
  let audience = config.resource.href
  const verify = createOAuthVerifier(config, async (url, init) => {
    assert.equal(url.href, config.introspectionUrl.href)
    assert.equal(init.redirect, "error")
    return Response.json({
      active: true,
      iss: issuer.href,
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 60,
      sub: "owner-a",
      client_id: "local-tests",
      grant_id: "grant-a",
      business_id: "business-a",
      scope: "widget:read"
    })
  })
  assert.deepEqual((await verify("synthetic-oauth-token")).principal.scopes, ["widget:read"])
  audience = "https://another.example.invalid/mcp"
  assert.equal(await verify("synthetic-oauth-token"), null)
})

test("the bridge receives a separate short-lived proof bound to the request body", async () => {
  const config = { url: new URL("https://bridge.example.invalid/internal/mcp/v1"), signingKey: Buffer.alloc(32, 1) }
  const backend = createRemoteBackend(config, async (url, init) => {
    assert.equal(url.href, config.url.href)
    const [header, claims] = init.headers.Authorization.slice(7).split(".")
    assert.equal(JSON.parse(Buffer.from(header, "base64url")).alg, "HS256")
    const payload = JSON.parse(Buffer.from(claims, "base64url"))
    assert.equal(payload.aud, "novalead-mcp-bridge-v1")
    assert.equal(payload.businessId, owner.businessId)
    assert.equal(payload.exp - payload.iat, 20)
    const { createHash } = await import("node:crypto")
    assert.equal(payload.bodyHash, createHash("sha256").update(init.body).digest("base64url"))
    assert.equal(init.redirect, "error")
    return Response.json({ accepted: true })
  })
  assert.deepEqual(await backend.execute("get_workspace_context", {}, owner, "test-receipt"), { accepted: true })
})
