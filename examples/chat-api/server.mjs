import { readFile } from "node:fs/promises"
import { createServer } from "node:https"

const { CHAT_API_INSTALLATION, CHAT_TLS_KEY, CHAT_TLS_CERT, CHAT_PORT = "3228" } = process.env
const base = new URL(CHAT_API_INSTALLATION)
if (
  base.protocol !== "https:" || base.username || base.password || base.search || base.hash ||
  !/^\/v1\/chat\/installations\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(base.pathname)
) throw new Error("Provide the complete HTTPS Chat API installation address")

const port = Number(CHAT_PORT)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid CHAT_PORT")

const files = new Map([
  ["/", ["text/html; charset=utf-8", await readFile(new URL("./index.html", import.meta.url))]],
  ["/chat.js", ["text/javascript; charset=utf-8", await readFile(new URL("./chat.js", import.meta.url))]],
  ["/socket.io.js", ["text/javascript; charset=utf-8", await readFile(new URL(import.meta.resolve("socket.io-client/dist/socket.io.js")))]],
  ["/config", ["application/json", JSON.stringify({ installation: base.href })]]
])

const browserPolicy = `default-src 'none'; script-src 'self'; connect-src 'self' ${base.origin} wss://${base.host}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`

const server = createServer({ key: await readFile(CHAT_TLS_KEY), cert: await readFile(CHAT_TLS_CERT) }, (req, res) => {
  const entry = req.method === "GET" ? files.get(req.url) : undefined
  if (!entry) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, {
    "Cache-Control": "no-store",
    "Content-Security-Policy": browserPolicy,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": entry[0]
  }).end(entry[1])
})
server.listen(port, "127.0.0.1", () => console.log(`Open https://127.0.0.1:${port} in your browser.`))
