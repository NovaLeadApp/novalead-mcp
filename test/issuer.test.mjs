import assert from "node:assert/strict"
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { test } from "node:test"
import { Redis } from "ioredis"
import { createIssuerGateway } from "../dist/issuer-gateway.js"
import { createNovaLeadIssuer } from "../dist/issuer.js"
import { redisIssuerAdapter } from "../dist/issuer-state.js"
import { createOAuthVerifier } from "../dist/upstream.js"

const loopback = "127.0.0.1"
const clientId = "fixture-client"
const introspectionId = "fixture-resource"
const cabinet = new URL("https://cabinet.example.invalid/")
const resource = new URL("https://mcp.example.invalid/mcp")
const identity = { accountId: "fixture-owner", businessId: "fixture-business", grantId: "fixture-grant" }
const redisUrl = process.env.MCP_ISSUER_TEST_REDIS_URL
const redisSocket = process.env.MCP_ISSUER_TEST_REDIS_SOCKET

test("the issuer bridge proof binds each action and exact request body", async () => {
  const key = randomBytes(32)
  const ids = new Set()
  const interactionId = randomUUID()
  const receipt = randomBytes(32).toString("base64url")
  const openResult = { consentUrl: new URL("/developers/mcp/authorize?request=" + randomUUID(), cabinet).href }
  const redeemResult = { decision: "approved", ...identity }
  const gateway = createIssuerGateway(new URL("https://bridge.example.invalid/internal/mcp/oauth/v1/"), key, async (url, init) => {
    const body = JSON.parse(init.body)
    const token = init.headers.Authorization.slice("Bearer ".length)
    const [header, payload, signature] = token.split(".")
    const claims = JSON.parse(Buffer.from(payload, "base64url"))
    assert.equal(url.origin, "https://bridge.example.invalid")
    assert.equal(url.pathname, "/internal/mcp/oauth/v1/" + claims.action)
    assert.equal(init.redirect, "error")
    assert.equal(body.interactionId, interactionId)
    assert.equal(body.clientId, clientId)
    assert.equal(signature, createHmac("sha256", key).update(header + "." + payload).digest("base64url"))
    assert.equal(claims.bodyHash, createHash("sha256").update(init.body).digest("base64url"))
    assert.equal(claims.aud, "novalead-mcp-issuer-v1")
    assert.equal(claims.exp - claims.iat, 20)
    assert.equal(claims.jti, body.requestId)
    assert.equal(ids.has(claims.jti), false)
    ids.add(claims.jti)
    assert.equal(body.receipt, claims.action === "redeem" ? receipt : undefined)
    return Response.json(claims.action === "open" ? openResult : redeemResult)
  })
  assert.deepEqual(await gateway.open(interactionId, clientId), openResult)
  assert.deepEqual(await gateway.redeem(interactionId, clientId, receipt), redeemResult)
})

test("OAuth with cabinet approval, PKCE, refresh and a distinct browser session", {
  skip: !redisUrl && !redisSocket && "Set a disposable issuer test Redis URL or socket"
}, async (t) => {
  const listener = createServer().listen(0, loopback)
  await once(listener, "listening")
  const { port } = listener.address()
  await new Promise(resolve => listener.close(resolve))
  const issuer = new URL("http://" + loopback + ":" + port + "/")
  const redirectUri = new URL("http://" + loopback + ":8382/callback")
  const introspectionSecret = randomBytes(32).toString("base64url")
  const receipt = randomBytes(32).toString("base64url")
  const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" })
  const calls = []
  let approved = true
  let allowProposals = false
  const redis = redisSocket ? new Redis(redisSocket) : new Redis(redisUrl)
  const adapter = redisIssuerAdapter(redis, "mcp-fixture:" + randomUUID())
  const { server, provider } = createNovaLeadIssuer({
    issuer, resource, cabinet, redirectUri, clientId, introspectionId, introspectionSecret, adapter,
    cookieKeys: [randomBytes(32).toString("base64url")],
    jwks: { keys: [{ ...privateKey, kid: "fixture", use: "sig" }] },
    gateway: {
      async open() {
        return { consentUrl: new URL("/developers/mcp/authorize?request=" + randomUUID(), cabinet).href }
      },
      async redeem(uid, requestingClient, submittedReceipt) {
        assert.equal(requestingClient, clientId)
        assert.equal(submittedReceipt, receipt)
        calls.push(uid)
        return approved ? {
          decision: "approved", ...identity,
          ...(allowProposals ? { scopes: ["widget:read", "widget:prepare"] } : {})
        } : { decision: "denied" }
      }
    }
  })
  const providerErrors = []
  provider.on("server_error", (_ctx, error) => providerErrors.push(error))
  server.listen(port, loopback)
  t.after(() => {
    server.close()
    redis.disconnect()
  })
  await once(server, "listening")

  const discovery = await fetch(new URL("/.well-known/oauth-authorization-server", issuer))
  assert.equal(discovery.status, 200)
  const metadata = await discovery.json()
  const verify = createOAuthVerifier({
    issuer, resource,
    introspectionUrl: new URL(metadata.introspection_endpoint),
    credentials: Buffer.from(introspectionId + ":" + introspectionSecret).toString("base64")
  })
  const cookies = new Map()
  async function browse(url, init) {
    const response = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: { Cookie: [...cookies.values()].join("; "), ...init?.headers }
    })
    for (const header of response.headers.getSetCookie()) {
      cookies.set(header.split("=", 1)[0], header.split(";", 1)[0])
    }
    return response
  }

  async function ask(scope = "widget:read") {
    const verifier = randomBytes(32).toString("base64url")
    const state = randomBytes(16).toString("base64url")
    const authorize = new URL(metadata.authorization_endpoint)
    authorize.search = new URLSearchParams({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri.href,
      scope, resource: resource.href, state, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url")
    }).toString()
    const auth = await browse(authorize)
    assert.equal(auth.status, 303)
    const interaction = new URL(auth.headers.get("location"), issuer)
    assert.match(interaction.pathname, /^\/interaction\//)
    const view = await browse(interaction)
    assert.equal(view.status, 303)
    assert.equal(new URL(view.headers.get("location")).origin, cabinet.origin)
    return { complete: new URL(interaction.href + "/complete"), verifier, state }
  }

  const attempt = await ask()
  const form = {
    method: "POST",
    headers: { Origin: cabinet.origin },
    body: new URLSearchParams({ receipt })
  }
  assert.equal((await browse(attempt.complete, { ...form, headers: { Origin: "https://foreign.example.invalid" } })).status, 403)
  assert.equal((await fetch(attempt.complete, form)).status, 400)
  assert.equal(calls.length, 0)

  async function complete(attempt) {
    const returnTo = await browse(attempt.complete, form)
    assert.equal(returnTo.status, 303, await returnTo.text())
    let result = new URL(returnTo.headers.get("location"), issuer)
    for (let hop = 0; hop < 4 && result.origin === issuer.origin; hop++) {
      const step = await browse(result)
      assert.ok([302, 303].includes(step.status), providerErrors.at(-1)?.stack ?? (await step.text()).slice(0, 1600))
      result = new URL(step.headers.get("location"), issuer)
    }
    assert.equal(result.origin, redirectUri.origin)
    assert.equal(result.searchParams.get("state"), attempt.state)
    return result.searchParams
  }

  const redirect = await complete(attempt)
  const code = redirect.get("code")
  assert.ok(code, redirect.toString())
  assert.equal(calls.length, 1)

  function grant(body) {
    return fetch(metadata.token_endpoint, {
      method: "POST",
      body: new URLSearchParams({ client_id: clientId, resource: resource.href, ...body })
    })
  }

  const exchange = {
    grant_type: "authorization_code", code, code_verifier: attempt.verifier, redirect_uri: redirectUri.href
  }
  const tokenResponses = await Promise.all([grant(exchange), grant(exchange)])
  assert.deepEqual(tokenResponses.map(item => item.status).sort(), [200, 400])
  const token = await tokenResponses.find(item => item.ok).json()
  // A replay of an already consumed code can cause the provider to revoke its entire grant.
  const approvedAgain = await ask()
  const currentCode = (await complete(approvedAgain)).get("code")
  assert.ok(currentCode)
  const tokens = await grant({ ...exchange, code: currentCode, code_verifier: approvedAgain.verifier }).then(item => item.json())
  assert.ok(token.access_token)
  assert.ok(tokens.access_token, JSON.stringify(tokens))
  assert.ok(tokens.refresh_token)
  assert.equal(tokens.id_token, undefined)
  assert.deepEqual((await verify(tokens.access_token))?.principal, { ...identity, clientId, scopes: ["widget:read"] })
  const renewed = await grant({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }).then(item => item.json())
  assert.ok(renewed.refresh_token)
  assert.notEqual(renewed.refresh_token, tokens.refresh_token)
  assert.deepEqual((await verify(renewed.access_token))?.principal, { ...identity, clientId, scopes: ["widget:read"] })
  const replay = await grant({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })
  assert.equal(replay.status, 400)
  assert.equal(await verify(renewed.access_token), null)

  allowProposals = true
  const delegated = await ask("widget:read widget:prepare")
  const delegatedCode = (await complete(delegated)).get("code")
  assert.ok(delegatedCode)
  const delegatedTokens = await grant({ ...exchange, code: delegatedCode, code_verifier: delegated.verifier }).then(item => item.json())
  assert.deepEqual((await verify(delegatedTokens.access_token))?.principal, { ...identity, clientId, scopes: ["widget:read", "widget:prepare"] })

  allowProposals = false
  const readOnly = await ask("widget:read widget:prepare")
  const readOnlyCode = (await complete(readOnly)).get("code")
  assert.ok(readOnlyCode)
  const readOnlyTokens = await grant({ ...exchange, code: readOnlyCode, code_verifier: readOnly.verifier }).then(item => item.json())
  assert.deepEqual((await verify(readOnlyTokens.access_token))?.principal, { ...identity, clientId, scopes: ["widget:read"] })

  approved = false
  const refused = await complete(await ask())
  assert.equal(refused.get("error"), "access_denied")
  assert.equal(refused.has("code"), false)
})
