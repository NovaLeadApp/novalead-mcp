import { createHmac } from "node:crypto"

// Pass the subject from the website's verified login.
export function signChatIdentity(subject, channelId, identitySecret, now = Date.now()) {
  if (!subject || !channelId || !identitySecret) throw new Error("Chat identity requires a verified subject and signing config")
  const iat = Math.floor(now / 1000)
  const claims = { sub: subject, aud: channelId, iat, exp: iat + 240 }
  const payload = "v1." + Buffer.from(JSON.stringify(claims)).toString("base64url")
  return payload + "." + createHmac("sha256", identitySecret).update(payload).digest("base64url")
}

// Use installation and website origin from trusted server configuration.
export async function createChatSession(installation, origin, credentials) {
  const response = await fetch(installation.replace(/\/$/, "") + "/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(credentials),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10000)
  })
  if (!response.ok) throw new Error("NovaLead session request returned " + response.status)
  return response.json()
}
