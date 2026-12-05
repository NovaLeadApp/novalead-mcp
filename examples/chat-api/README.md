# Chat API starter

Use a test widget and allow the same exact HTTPS origin in its domain settings and the Chat API installation. Enable **Guests** in the installation. Copy the full Chat API address from **API and webhooks → MCP and chat → Chat API**.

From the repository root, run `pnpm install --frozen-lockfile`. Use a trusted local TLS certificate for the browser. The preview binds to loopback.

```sh
export CHAT_API_INSTALLATION='https://api.novalead.ru/v1/chat/installations/YOUR_INSTALLATION_ID'
export CHAT_TLS_CERT='/path/to/local.crt'
export CHAT_TLS_KEY='/path/to/local.key'
node examples/chat-api/server.mjs
```

Open `https://127.0.0.1:3228` or the port given by `CHAT_PORT`. Allow that exact origin in NovaLead. Send a message, reply from Helpdesk and watch the answer appear. The reference browser client keeps the guest session in memory. It uses a fresh Socket.IO ticket after each disconnect and an HTTP cursor to catch up with history. Its Retry button reuses the original message ID and request body.

## Server-side session issuance

The browser above creates its own guest session. A website backend can also create a guest session and return it through its own rate-limited endpoint. Pass the configured site origin and installation instead of deriving them from untrusted input.

```js
import { createChatSession, signChatIdentity } from "./session.mjs"

const guest = await createChatSession(installationUrl, websiteOrigin, { mode: "guest" })
// If restoring a guest, also pass its verified sessionId and resumeToken.

const identityToken = signChatIdentity(authenticatedUser.id, widgetChannelId, identitySecret)
const identified = await createChatSession(installationUrl, websiteOrigin, { mode: "identified", identityToken })
```

Read the authenticated user's ID from the website's own session. Keep `identitySecret` on its server. The NovaLead API binds a token to the installation and website origin. Return credentials only to the same visitor, over HTTPS, and keep them out of analytics and logs.

## Ready-made embed

Find the published widget with `get_workspace_context`, then use `get_widget_installation` with that widget's ID and `mode: "embed"`. Paste the returned `embedCode` before `</body>` of a minimal HTML page. Use the exact loader address returned by the tool. Open the allowed website, send a test message and reply through the same Helpdesk. The local MCP demo returns fixture URLs for this step.
