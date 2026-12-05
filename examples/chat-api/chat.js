const config = await fetch("/config", { cache: "no-store" }).then((response) => response.json())
const base = new URL(config.installation)
const installationId = base.pathname.split("/").at(-1)
const status = document.querySelector("#status")
const history = document.querySelector("#history")
const form = document.querySelector("#message")
const text = document.querySelector("#text")
const send = document.querySelector("#send")
const end = document.querySelector("#end")
const labels = { visitor: "You", ai: "Nova AI", operator: "Operator" }
const messages = new Map()
const requests = new AbortController()

let session, refresh, validUntil, conversation, after, read, pending, socket, reconnect, poll
let syncRequested = false
let stopped = false
let reconnectDelay = 1000

async function request(path, { method = "GET", body, token } = {}) {
  const response = await fetch(base.href + path, {
    method,
    headers: {
      ...(body && { "Content-Type": "application/json" }),
      ...(token && { Authorization: "Bearer " + token })
    },
    body: body && JSON.stringify(body),
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.any([requests.signal, AbortSignal.timeout(10000)])
  })
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}))
    throw Object.assign(new Error("Chat API returned " + response.status), { status: response.status, code: problem.code })
  }
  return response.status === 204 ? undefined : response.json()
}

async function visitorSession(rejectedToken) {
  if (session?.token !== rejectedToken && validUntil > Date.now() + 5000) return session
  refresh ??= request("/sessions", {
    method: "POST",
    body: { mode: "guest", ...(session && { sessionId: session.sessionId, resumeToken: session.resumeToken }) }
  }).then((fresh) => {
    session = { ...fresh, resumeToken: fresh.resumeToken ?? session?.resumeToken }
    validUntil = Date.now() + fresh.expiresIn * 1000
    return session
  }).finally(() => { refresh = undefined })
  return refresh
}

async function authorized(path, options) {
  const { token } = await visitorSession()
  try {
    return await request(path, { ...options, token })
  } catch (error) {
    if (error.status !== 401) throw error
    const fresh = await visitorSession(token)
    return request(path, { ...options, token: fresh.token })
  }
}

function render(items) {
  for (const item of items) {
    if (messages.has(item.id)) continue
    const row = document.createElement("li")
    row.textContent = labels[item.authorKind] + ": " + item.text
    messages.set(item.id, row)
    history.append(row)
  }
}

function syncHistory() {
  syncRequested = true
  read ??= (async () => {
    while (!stopped && syncRequested && conversation) {
      syncRequested = false
      const cursor = after
      const path = "/conversations/" + encodeURIComponent(conversation) + "/messages?limit=30"
      let page
      try {
        page = await authorized(cursor ? path + "&after=" + encodeURIComponent(cursor) : path)
      } catch (error) {
        if (!cursor || error.code !== "CURSOR_RESET_REQUIRED") throw error
        after = undefined
        messages.clear()
        history.replaceChildren()
        syncRequested = true
        continue
      }
      render(page.items)
      after = page.after
      syncRequested ||= Boolean(cursor && page.hasMore && after !== cursor)
    }
  })().finally(() => { read = undefined })
  return read
}

function backgroundSync() {
  if (!stopped) void syncHistory().catch((error) => {
    if ([401, 403, 404].includes(error.status)) stop("This chat is unavailable. Reload to try again.")
  })
}

function scheduleReconnect() {
  if (stopped || reconnect) return
  socket?.removeAllListeners().disconnect()
  socket = undefined
  status.textContent = "Reconnecting. Checking chat history in the meantime."
  reconnect = setTimeout(() => {
    reconnect = undefined
    void connectSocket()
  }, reconnectDelay)
  reconnectDelay = Math.min(30000, reconnectDelay * 2)
}

async function connectSocket() {
  try {
    const visitor = await visitorSession()
    const { ticket } = await authorized("/sessions/" + encodeURIComponent(visitor.sessionId) + "/realtime-ticket", { method: "POST" })
    if (stopped) return
    const connection = globalThis.io(base.origin + "/chat-v1", {
      autoConnect: false, reconnection: false, transports: ["websocket"], auth: { installationId, ticket }
    })
    socket = connection
    socket.on("chat.changed", backgroundSync)
    socket.on("connect_error", scheduleReconnect)
    socket.on("disconnect", scheduleReconnect)
    socket.on("connect", async () => {
      try {
        const ack = await connection.timeout(5000).emitWithAck("chat.subscribe")
        if (connection !== socket || stopped) return
        if (!ack?.accepted) return scheduleReconnect()
        reconnectDelay = 1000
        status.textContent = "Connected"
        backgroundSync()
      } catch {
        if (connection === socket) scheduleReconnect()
      }
    })
    socket.connect()
  } catch (error) {
    if ([401, 403, 404].includes(error.status)) stop("This chat is unavailable. Reload to try again.")
    else scheduleReconnect()
  }
}

function stop(reason) {
  stopped = true
  clearInterval(poll)
  clearTimeout(reconnect)
  requests.abort()
  socket?.removeAllListeners().disconnect()
  session = pending = undefined
  form.reset()
  text.disabled = send.disabled = end.disabled = true
  status.textContent = reason
}

form.addEventListener("submit", async (event) => {
  event.preventDefault()
  if (stopped || send.disabled || !text.value.trim()) return
  const path = conversation ? "/conversations/" + encodeURIComponent(conversation) + "/messages" : "/conversations"
  pending ??= { path, body: { clientMessageId: crypto.randomUUID(), text: text.value.trim() } }
  text.readOnly = send.disabled = end.disabled = true
  try {
    const receipt = await authorized(pending.path, { method: "POST", body: pending.body })
    conversation = receipt.conversationId
    pending = undefined
    text.readOnly = false
    form.reset()
    send.textContent = "Send"
    backgroundSync()
  } catch (error) {
    if ([401, 403, 404, 409].includes(error.status)) {
      stop("This chat changed or expired. Reload to start a new session.")
      return
    }
    status.textContent = "Could not confirm delivery. Retry the same message."
    send.textContent = "Retry message"
  } finally {
    if (!stopped) send.disabled = end.disabled = false
  }
})

end.addEventListener("click", async () => {
  text.disabled = send.disabled = end.disabled = true
  try {
    await authorized("/sessions/" + encodeURIComponent(session.sessionId), { method: "DELETE" })
    stop("Session ended.")
  } catch {
    stop("Disconnected. NovaLead could not confirm the session ended.")
  }
})

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") backgroundSync()
})
try {
  const list = await authorized("/conversations?limit=30")
  conversation = list.items.find((item) => item.status.toLowerCase() !== "closed")?.id
  await syncHistory()
  text.disabled = send.disabled = end.disabled = false
  poll = setInterval(backgroundSync, 8000)
  void connectSocket()
} catch {
  stop("Could not start the chat. Check the allowed website and whether guest access is enabled.")
}
