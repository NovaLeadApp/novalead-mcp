import { randomUUID } from "node:crypto"
import type { Backend, Principal, ToolOutput } from "./contract.js"
import { ToolFailure, tools } from "./contract.js"

type Operation = ToolOutput<"get_widget_launch_status">
type Installation = ToolOutput<"get_widget_installation">
type Draft = {
  businessId: string
  operation: Operation
  input: ReturnType<typeof tools.prepare_widget_launch.input.parse>
}

export function createDemoBackend(): Backend {
  const drafts = new Map<string, Draft>()
  const published = new Map<string, Draft>()
  const receipts = new Map<string, { fingerprint: string; result: Operation }>()

  return {
    async execute(name, input, principal, requestId) {
      if (!principal.scopes.includes(tools[name].scope)) throw new ToolFailure("SCOPE_REQUIRED")
      switch (name) {
        case "prepare_widget_design":
        case "get_widget_design_status":
          throw new ToolFailure("UNAVAILABLE")
        case "get_workspace_context":
          return {
            businessId: principal.businessId,
            name: "Synthetic NovaLead workspace",
            installations: Array.from(published.values())
              .filter((item) => item.businessId === principal.businessId)
              .map(({ operation, input: draft }) => ({
                id: operation.installationId,
                name: draft.settings.title,
                revision: operation.revision
              })),
            capabilities: ["embed", "custom_chat"]
          }
        case "prepare_widget_launch": {
          const value = tools.prepare_widget_launch.input.parse(input)
          return mutate(principal, name, value, () => {
            const previous = value.installationId ? findPublished(value.installationId, principal) : undefined
            if (drafts.size >= 100) throw new ToolFailure("UNAVAILABLE")
            const id = randomUUID()
            const operation: Operation = {
              operationId: id,
              stage: "prepare",
              status: "succeeded",
              revision: (previous?.operation.revision ?? 0) + 1,
              installationId: value.installationId ?? null,
              nextAction: "test",
              requestId
            }
            drafts.set(id, { businessId: principal.businessId, operation, input: value })
            return operation
          })
        }
        case "get_widget_launch_status": {
          const value = tools.get_widget_launch_status.input.parse(input)
          return findDraft(value.operationId, principal).operation
        }
        case "test_widget_launch": {
          const value = tools.test_widget_launch.input.parse(input)
          return mutate(principal, name, value, () => {
            const draft = findDraft(value.operationId, principal)
            if (draft.operation.revision !== value.expectedRevision || draft.operation.stage === "apply") {
              throw new ToolFailure("CONFLICT")
            }
            draft.operation = { ...draft.operation, stage: "test", nextAction: "apply", requestId }
            return draft.operation
          })
        }
        case "apply_widget_launch": {
          const value = tools.apply_widget_launch.input.parse(input)
          return mutate(principal, name, value, () => {
            const draft = findDraft(value.operationId, principal)
            const current = draft.operation
            if (current.revision !== value.expectedRevision || current.stage !== "test")
              throw new ToolFailure("CONFLICT")
            const id = current.installationId ?? randomUUID()
            const previous = published.get(id)
            if (previous && previous.operation.revision !== current.revision - 1) throw new ToolFailure("CONFLICT")
            draft.operation = { ...current, stage: "apply", nextAction: "install", installationId: id, requestId }
            published.set(id, draft)
            return draft.operation
          })
        }
        case "get_widget_installation": {
          const value = tools.get_widget_installation.input.parse(input)
          const draft = findPublished(value.installationId, principal)
          const result: Installation = {
            installationId: value.installationId,
            mode: value.mode,
            revision: draft.operation.revision,
            identityMode: draft.input.settings.identityMode,
            documentationUrl: "https://demo.example.invalid/docs"
          }
          if (value.mode === "custom_chat") {
            return {
              ...result,
              apiBaseUrl: "https://demo.example.invalid/v1/chat/installations/" + value.installationId
            }
          }
          const loaderUrl = "https://demo.example.invalid/widget/" + value.installationId
          return { ...result, loaderUrl, embedCode: '<script async src="' + loaderUrl + '"></script>' }
        }
        case "check_widget_installation": {
          const value = tools.check_widget_installation.input.parse(input)
          const draft = findPublished(value.installationId, principal)
          return {
            installationId: value.installationId,
            checkedUrl: value.websiteUrl,
            originAllowed: draft.input.settings.allowedOrigins.includes(new URL(value.websiteUrl).origin),
            scriptDetected: null,
            browserVerified: null,
            conversationVerified: null
          }
        }
      }
    }
  }

  function findDraft(id: string, principal: Principal) {
    return authorize(drafts.get(id), principal)
  }

  function findPublished(id: string, principal: Principal) {
    return authorize(published.get(id), principal)
  }

  function mutate(principal: Principal, name: string, input: { requestKey: string }, run: () => Operation) {
    const key = JSON.stringify([principal.businessId, principal.grantId, name, input.requestKey])
    const fingerprint = JSON.stringify(input)
    const previous = receipts.get(key)
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new ToolFailure("CONFLICT")
      return previous.result
    }
    if (receipts.size >= 400) throw new ToolFailure("UNAVAILABLE")
    const result = run()
    receipts.set(key, { fingerprint, result })
    return result
  }
}

function authorize(draft: Draft | undefined, principal: Principal): Draft {
  if (draft?.businessId !== principal.businessId) throw new ToolFailure("NOT_FOUND")
  return draft
}
