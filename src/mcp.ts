import { randomUUID } from "node:crypto"
import { createMcpHandler, McpServer, type CallToolResult } from "@modelcontextprotocol/server"
import type { Backend, Principal, ToolInput, ToolName } from "./contract.js"
import { principalSchema, ToolFailure, tools } from "./contract.js"

export function createNovaLeadMcp(
  backend: Backend,
  enabledTools: readonly ToolName[],
  reportFailure?: (requestId: string) => void
) {
  return createMcpHandler(
    ({ authInfo }) => {
      const principal = principalSchema.parse(authInfo?.extra?.principal)
      const server = new McpServer({ name: "novalead-mcp", version: "0.1.0-alpha.0" })
      for (const name of enabledTools) {
        registerTool(server, name, principal, backend, reportFailure)
      }
      return server
    },
    { legacy: "stateless", responseMode: "json", maxRequestBodySize: 64 * 1024, maxSubscriptions: 0 }
  )
}

function registerTool<N extends ToolName>(
  server: McpServer,
  name: N,
  principal: Principal,
  backend: Backend,
  reportFailure?: (requestId: string) => void
) {
  const definition = tools[name]
  if (!principal.scopes.includes(definition.scope)) return

  server.registerTool(
    name,
    {
      description: definition.description,
      inputSchema: definition.input,
      outputSchema: definition.output,
      annotations: {
        readOnlyHint: definition.readOnly,
        destructiveHint: name === "apply_widget_launch",
        openWorldHint: name === "check_widget_installation" || name === "prepare_widget_launch"
      }
    },
    async (input: unknown): Promise<CallToolResult> => {
      const requestId = randomUUID()
      try {
        const result = await backend.execute(name, input as ToolInput<N>, principal, requestId)
        const output = definition.output.parse(result)
        return { structuredContent: output, content: [{ type: "text", text: JSON.stringify(output) }] }
      } catch (error) {
        if (!(error instanceof ToolFailure)) reportFailure?.(requestId)
        const failure = error instanceof ToolFailure ? error : new ToolFailure("UNAVAILABLE")
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ code: failure.code, message: failure.message, requestId }) }]
        }
      }
    }
  )
}
