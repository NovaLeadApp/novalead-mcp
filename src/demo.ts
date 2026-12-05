import { timingSafeEqual } from "node:crypto"
import { scopes, tools } from "./contract.js"
import type { ToolName } from "./contract.js"
import { createDemoBackend } from "./demo-backend.js"
import { createNovaLeadHttpServer } from "./http.js"

const token = process.env.NOVALEAD_MCP_DEMO_TOKEN
if (!token || !/^[A-Za-z0-9_-]{24,128}$/.test(token)) {
  throw new Error("Set NOVALEAD_MCP_DEMO_TOKEN to a random URL-safe token with at least 24 characters")
}
const port = Number(process.env.NOVALEAD_MCP_DEMO_PORT ?? "3188")
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid demo port")
const resource = new URL("http://127.0.0.1:" + port + "/mcp")
const expected = Buffer.from(token)
const server = createNovaLeadHttpServer({
  resource,
  enabledTools: (Object.keys(tools) as ToolName[]).filter((name) => name !== "prepare_widget_design" && name !== "get_widget_design_status"),
  backend: createDemoBackend(),
  async verifyToken(value) {
    const provided = Buffer.from(value)
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null
    return {
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      principal: {
        grantId: "demo-grant",
        businessId: "demo-business",
        accountId: "demo-owner",
        clientId: "demo",
        scopes: [...scopes]
      }
    }
  }
})
server.listen(port, "127.0.0.1", () => process.stdout.write("Synthetic MCP demo listening at " + resource.href + "\n"))
