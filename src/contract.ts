import { z } from "zod"

export const scopes = ["widget:read", "widget:prepare", "widget:test", "widget:publish"] as const
export type Scope = (typeof scopes)[number]

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const shortText = z.string().trim().min(1).max(160)
const httpsUrl = z.url({ protocol: /^https$/ }).max(2048)
const mode = z.enum(["embed", "custom_chat"])

export const principalSchema = z.strictObject({
  grantId: identifier,
  accountId: identifier,
  businessId: identifier,
  clientId: z.string().min(1).max(512),
  scopes: z.array(z.enum(scopes)).max(scopes.length)
})
export type Principal = z.infer<typeof principalSchema>

const installation = z.strictObject({
  id: identifier, name: shortText, revision: z.number().int().nonnegative(),
  latestRevision: z.number().int().nonnegative().optional()
})
const settings = z.strictObject({
  title: shortText,
  greeting: z.string().trim().min(1).max(1000),
  language: z.enum(["ru", "en"]),
  primaryColor: z.string().regex(/^#[0-9a-f]{6}$/i),
  allowedOrigins: z
    .array(httpsUrl.refine((value) => new URL(value).origin === value))
    .min(1)
    .max(20),
  identityMode: z.enum(["guest", "identified", "both"])
})

const operation = z.strictObject({
  operationId: identifier,
  stage: z.enum(["prepare", "test", "apply"]),
  status: z.enum(["queued", "running", "awaiting_confirmation", "succeeded", "needs_retry", "failed"]),
  revision: z.number().int().nonnegative(),
  installationId: identifier.nullable(),
  nextAction: z.enum(["test", "confirm", "apply", "retry", "install", "wait"]).nullable(),
  confirmationUrl: httpsUrl.optional(),
  requestId: identifier
})

const designProposal = z.strictObject({
  operationId: z.uuid(),
  installationId: identifier,
  expectedRevision: z.number().int().nonnegative(),
  status: z.enum(["awaiting_confirmation", "published", "expired"]),
  expiresAt: z.iso.datetime(),
  publishedRevision: z.number().int().nonnegative().nullable(),
  confirmationUrl: httpsUrl
})

const entry = <I extends z.ZodObject, O extends z.ZodObject>(
  scope: Scope,
  description: string,
  input: I,
  output: O,
  readOnly = false
) => ({ scope, description, input, output, readOnly })

export const tools = {
  get_workspace_context: entry(
    "widget:read",
    "Read the authorized NovaLead business and its chat installations. Call this first to select an existing installation.",
    z.strictObject({}),
    z.strictObject({
      businessId: identifier,
      name: shortText,
      installations: z.array(installation).max(100),
      capabilities: z.array(mode).max(2)
    }),
    true
  ),
  prepare_widget_design: entry(
    "widget:prepare",
    "Propose appearance changes to an existing NovaLead widget. Use its ID and latestRevision (or revision when absent) from get_workspace_context, and a stable requestKey for retries. Share confirmationUrl with the owner, who can review and publish the exact changes in NovaLead. This tool cannot publish.",
    z.strictObject({
      installationId: identifier,
      requestKey: identifier,
      expectedRevision: z.number().int().nonnegative().max(2_000_000_000),
      changes: z.strictObject({
        title: z.string().trim().min(1).max(60).optional(),
        greeting: z.string().trim().min(1).max(160).optional(),
        primaryColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional()
      }).refine((value) => Object.keys(value).length > 0)
    }),
    designProposal
  ),
  get_widget_design_status: entry(
    "widget:prepare",
    "Check whether the owner has published a widget appearance proposal, and get the resulting revision.",
    z.strictObject({ operationId: z.uuid() }),
    designProposal,
    true
  ),
  prepare_widget_launch: entry(
    "widget:prepare",
    "Save a launch draft for a new or existing chat installation. Use an existing installation ID from get_workspace_context, and reuse requestKey when retrying the same input. Does not publish changes.",
    z.strictObject({
      installationId: identifier.optional(),
      requestKey: identifier,
      mode,
      websiteUrl: httpsUrl,
      settings
    }),
    operation
  ),
  get_widget_launch_status: entry(
    "widget:read",
    "Read the last committed status of a launch operation. Follow nextAction, including owner confirmation when required.",
    z.strictObject({ operationId: identifier }),
    operation,
    true
  ),
  test_widget_launch: entry(
    "widget:test",
    "Test one draft revision on isolated questions. Use this before applying the draft. Does not send messages to customers.",
    z.strictObject({
      operationId: identifier,
      expectedRevision: z.number().int().nonnegative(),
      requestKey: identifier,
      questions: z.array(z.string().trim().min(1).max(500)).min(1).max(5)
    }),
    operation
  ),
  apply_widget_launch: entry(
    "widget:publish",
    "Publish the exact draft revision after the backend has verified owner confirmation. Reuse the same requestKey for the same attempt. If confirmation is requested, present confirmationUrl to the owner.",
    z.strictObject({
      operationId: identifier,
      expectedRevision: z.number().int().nonnegative(),
      requestKey: identifier
    }),
    operation
  ),
  get_widget_installation: entry(
    "widget:read",
    "Read the canonical installation details for a published installation. Select embed for the script or custom_chat for the visitor API. This never returns signing secrets.",
    z.strictObject({ installationId: identifier, mode }),
    z.strictObject({
      installationId: identifier,
      revision: z.number().int().nonnegative(),
      mode,
      loaderUrl: httpsUrl.optional(),
      embedCode: z.string().max(4096).optional(),
      apiBaseUrl: httpsUrl.optional(),
      documentationUrl: httpsUrl,
      identityMode: settings.shape.identityMode
    }),
    true
  ),
  check_widget_installation: entry(
    "widget:test",
    "Check how one authorized installation is configured for a selected page. Read the separate evidence fields before reporting success. Unknown means the check did not establish the fact.",
    z.strictObject({ installationId: identifier, websiteUrl: httpsUrl }),
    z.strictObject({
      installationId: identifier,
      checkedUrl: httpsUrl,
      originAllowed: z.boolean(),
      scriptDetected: z.boolean().nullable(),
      browserVerified: z.boolean().nullable(),
      conversationVerified: z.boolean().nullable()
    })
  )
} as const

export type ToolName = keyof typeof tools
export type ToolInput<N extends ToolName> = z.infer<(typeof tools)[N]["input"]>
export type ToolOutput<N extends ToolName> = z.infer<(typeof tools)[N]["output"]>
export type Backend = {
  execute<N extends ToolName>(name: N, input: ToolInput<N>, principal: Principal, requestId: string): Promise<unknown>
}

const failureMessages = {
  NOT_FOUND: "The requested resource is unavailable. Use an ID from the selected business.",
  CONFLICT: "The draft revision or request key conflicts. Refresh the operation before continuing.",
  SCOPE_REQUIRED: "Reconnect and authorize the permission for this operation.",
  UNAVAILABLE: "NovaLead is temporarily unavailable. Retry with the same request key if the input is unchanged."
} as const

export class ToolFailure extends Error {
  constructor(readonly code: keyof typeof failureMessages) {
    super(failureMessages[code])
  }
}
