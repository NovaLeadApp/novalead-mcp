import type { Redis } from "ioredis"
import { errors } from "oidc-provider"
import type { Adapter, AdapterFactory, AdapterPayload } from "oidc-provider"

const consumeArtifact = `
local value = redis.call('GET', KEYS[1])
if not value then return 0 end
local payload = cjson.decode(value)
if payload.consumed then return 0 end
payload.consumed = tonumber(ARGV[1])
redis.call('SET', KEYS[1], cjson.encode(payload), 'KEEPTTL')
return 1
`

export function redisIssuerAdapter(redis: Redis, prefix: string): AdapterFactory {
  return (name): Adapter => {
    const artifact = (id: string) => prefix + ":artifact:" + name + ":" + id
    const grantIndex = (id: string) => prefix + ":grant:" + id
    const index = (kind: string, value: string) => prefix + ":" + name + ":" + kind + ":" + value

    async function find(id: string) {
      const row = await redis.get(artifact(id))
      return row === null ? undefined : JSON.parse(row) as AdapterPayload
    }

    async function lookup(kind: string, value: string) {
      const id = await redis.get(index(kind, value))
      return id ? find(id) : undefined
    }

    return {
      async upsert(id, payload, expiresIn) {
        const key = artifact(id)
        const batch = redis.multi()
        if (expiresIn !== undefined && expiresIn < 1) return
        const write = (target: string, value: string) => {
          if (expiresIn !== undefined) batch.set(target, value, "EX", expiresIn)
          else batch.set(target, value)
        }
        write(key, JSON.stringify(payload))
        if (payload.uid) write(index("uid", payload.uid), id)
        if (payload.userCode) write(index("code", payload.userCode), id)
        if (payload.grantId) {
          const keyIndex = grantIndex(payload.grantId)
          batch.sadd(keyIndex, key)
          if (expiresIn !== undefined) {
            batch.expire(keyIndex, expiresIn, "NX")
            batch.expire(keyIndex, expiresIn, "GT")
          }
        }
        const result = await batch.exec()
        if (!result || result.some(([error]) => error)) throw new Error("OAuth state could not be stored")
      },
      find,
      findByUid: uid => lookup("uid", uid),
      findByUserCode: code => lookup("code", code),
      async consume(id) {
        const consumed = await redis.eval(consumeArtifact, 1, artifact(id), Math.floor(Date.now() / 1000))
        if (consumed !== 1) throw new errors.InvalidGrant("OAuth artifact has already been used or expired")
      },
      async destroy(id) {
        await redis.del(artifact(id))
      },
      async revokeByGrantId(id) {
        const key = grantIndex(id)
        const artifacts = await redis.smembers(key)
        await redis.del(key, ...artifacts)
      }
    }
  }
}
