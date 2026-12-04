import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { encrypt, importWrappingKey, Wrapping } from "../src/crypto"
import { recordEnvironment } from "../src/ledger"
import { activeDataKey, Db, rotateDataKey, setSecret } from "../src/store"
import { importVerifyKey, verifySecrets } from "../src/verify"
import { effect } from "./effect"
import { startMiniflare } from "./miniflare"

// The row-by-row check a restore drill compares between the live database
// and the restored one. Its own database, since rotating rewrites rows.

const { db } = await startMiniflare()
const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const wrappingB64 = randomKey()
const wrapping = await Effect.runPromise(importWrappingKey(wrappingB64, "urn:portona:test"))

const ID = "env_verify00001"
const BUNDLE = "vfy/app"
const sql = (query: string, ...params: Array<unknown>) =>
  Effect.promise(() =>
    db
      .prepare(query)
      .bind(...params)
      .run(),
  )

const verify = (wrappingBase64 = wrappingB64) =>
  Effect.gen(function* () {
    const key = yield* importVerifyKey(wrappingBase64)
    const result = yield* verifySecrets(key)
    return { ...result, by: Object.fromEntries(result.rows.map((r) => [r.name, r])) }
  })

effect(
  "verify reports each secret by a keyed digest that survives a data-key rotation, never the value",
  () =>
    Effect.gen(function* () {
      yield* recordEnvironment(ID, BUNDLE)
      const set = (name: string, value: string) =>
        setSecret({ bundle: BUNDLE, name, value, actor: "a", environment_id: ID })
      for (const name of ["OK", "DIFFERS", "BROKEN"]) yield* set(name, `canary-${name} ✓`)

      const before = yield* verify()
      expect(JSON.stringify(before)).not.toContain("canary")
      yield* rotateDataKey({ bundle: BUNDLE, environment_id: ID, actor: "a" })
      const after = yield* verify()
      // Every value has a digest, so equal digests below are never two nulls.
      for (const r of [...before.rows, ...after.rows]) expect(r.digest).toMatch(/^[0-9a-f]{32}$/)
      for (const name of ["OK", "DIFFERS", "BROKEN"]) {
        expect(after.by[name].data_key_version).toBe(2)
        expect(after.by[name].wrapping_key_id).toBe(wrapping.id)
        expect(after.by[name].digest).toBe(before.by[name].digest)
      }
      // Keyed: another wrapping key gives other digests for the same values.
      const other = yield* verify(randomKey())
      expect(other.by.OK.digest).not.toBe(before.by.OK.digest)

      // Now break things, each its own way.
      const dataKey = yield* activeDataKey(ID, BUNDLE)
      const wrong = yield* encrypt(
        dataKey.key,
        { environment_id: ID, name: "DIFFERS", version: 1 },
        "another value",
      )
      yield* sql(
        "update secrets set iv = ?, ciphertext = ? where environment_id = ? and name = 'DIFFERS'",
        wrong.iv,
        wrong.ciphertext,
        ID,
      )
      yield* sql(
        `update secrets set ciphertext = (select ciphertext from secrets where name = 'OK')
         where environment_id = ? and name = 'BROKEN'`,
        ID,
      )
      yield* sql(
        `insert into secrets (environment_id, name, version, data_key_version, iv, ciphertext,
           updated_at, updated_by)
         values ('env_gone000001', 'ORPHAN', 1, 1, x'00', x'00', '', '')`,
      )

      const broken = yield* verify()
      expect(Object.fromEntries(broken.rows.map((r) => [r.name, r.state]))).toEqual({
        BROKEN: "undecryptable",
        DIFFERS: "ok",
        OK: "ok",
      })
      expect(broken.by.BROKEN.digest).toBeNull()
      expect(broken.by.DIFFERS.digest).not.toBe(after.by.DIFFERS.digest)
      expect(broken.by.OK.digest).toBe(after.by.OK.digest)
      expect(broken.summary).toEqual({ rows: 3, undecryptable: 1, orphans: 1 })
    }),
  Layer.mergeAll(Layer.succeed(Db, db), Layer.succeed(Wrapping, { current: wrapping })),
)
