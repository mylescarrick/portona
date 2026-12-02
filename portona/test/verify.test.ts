import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { encryptWithDataKey, importMasterKey, MasterKeys, Wrapping } from "../src/crypto"
import { activeDataKey, Db, reencryptSecrets, setSecret } from "../src/store"
import { importVerifyKey, verifySecrets, type VerifiedRow } from "../src/verify"
import { effect } from "./effect"
import { startMiniflare } from "./miniflare"

// M3 phase 5: the row-by-row check a restore drill compares between the live
// database and the restored one. Its own database, since re-encrypting
// rewrites every row.

const { db } = await startMiniflare()
const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const wrappingB64 = randomKey()
const [master, newMaster, wrappingKey] = await Effect.runPromise(
  Effect.all([
    importMasterKey(randomKey()),
    importMasterKey(randomKey()),
    importMasterKey(wrappingB64),
  ]),
)
const wrapping = { ...wrappingKey, audience: "urn:portona:test" }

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
  "verify reports each row and its copy by a keyed digest that survives a master key rotation, never the value",
  () =>
    Effect.gen(function* () {
      yield* sql(
        "insert into environments (id, name, first_seen_at) values (?, ?, ?)",
        ID,
        BUNDLE,
        "2026-11-28T00:00:00.000Z",
      )
      const set = (name: string, value: string) =>
        setSecret({ bundle: BUNDLE, name, value, actor: "a", environment_id: ID })
      for (const name of ["OK", "DIFFERS", "BROKEN", "COPYBAD"])
        yield* set(name, `canary-${name} ✓`)
      // A write without its copy, as by a release before 0.6: the copy is of v1.
      yield* set("STALE", "canary-STALE-1")
      yield* setSecret({ bundle: BUNDLE, name: "STALE", value: "canary-STALE-2", actor: "a" })
      yield* setSecret({ bundle: "plain/app", name: "PLAIN", value: "canary-PLAIN", actor: "a" })

      const before = yield* verify()
      const text = JSON.stringify(before)
      expect(text).not.toContain("canary")
      // Rotate the master key and re-encrypt: values and wrapping key unchanged.
      const rotated = { current: newMaster, previous: master }
      yield* reencryptSecrets("a").pipe(Effect.provideService(MasterKeys, rotated))
      const after = yield* verify().pipe(Effect.provideService(MasterKeys, rotated))
      // Every value has a digest, so equal digests below are never two nulls.
      for (const r of [...before.rows, ...after.rows]) expect(r.digest).toMatch(/^[0-9a-f]{32}$/)
      for (const name of ["OK", "STALE", "PLAIN"]) {
        expect(after.by[name].key_id).toBe(newMaster.id)
        expect(after.by[name].digest).toBe(before.by[name].digest)
      }
      // Keyed: another wrapping key gives other digests for the same values.
      const other = yield* verify(randomKey()).pipe(Effect.provideService(MasterKeys, rotated))
      expect(other.by.OK.digest).not.toBe(before.by.OK.digest)

      // Now break things, each its own way.
      const dataKey = yield* activeDataKey(ID, BUNDLE)
      const wrong = yield* encryptWithDataKey(
        dataKey.key,
        { environment_id: ID, name: "DIFFERS", version: 1 },
        "another value",
      )
      yield* sql(
        "update secrets_v2 set iv = ?, ciphertext = ? where environment_id = ? and name = 'DIFFERS'",
        wrong.iv,
        wrong.ciphertext,
        ID,
      )
      yield* sql(
        `update secrets_v2 set ciphertext = (select ciphertext from secrets_v2 where name = 'OK')
         where environment_id = ? and name = 'COPYBAD'`,
        ID,
      )
      yield* sql("update secrets set key_id = '0000000000000000' where name = 'BROKEN'")
      yield* sql(
        `insert into secrets_v2 (environment_id, name, version, data_key_version, iv, ciphertext,
           legacy_iv, updated_at, updated_by)
         values ('env_gone000001', 'ORPHAN', 1, 1, x'00', x'00', x'00', '', '')`,
      )

      const broken = yield* verify().pipe(Effect.provideService(MasterKeys, rotated))
      const status = (r: VerifiedRow) => `${r.row}/${r.copy}`
      expect(Object.fromEntries(broken.rows.map((r) => [r.name, status(r)]))).toEqual({
        BROKEN: "undecryptable/ok",
        COPYBAD: "ok/undecryptable",
        DIFFERS: "ok/differs",
        OK: "ok/ok",
        PLAIN: "ok/none",
        STALE: "ok/stale",
      })
      // A row that no longer decrypts is still identified by its copy's value.
      expect(broken.by.BROKEN.digest).toBe(after.by.BROKEN.digest)
      // DIFFERS reports its row's value, not the copy's.
      expect(broken.by.DIFFERS.digest).toBe(after.by.DIFFERS.digest)
      expect(broken.summary).toEqual({
        rows: 6,
        undecryptable: 1,
        copies: { ok: 2, differs: 1, stale: 1, undecryptable: 1, none: 1 },
        orphanCopies: 1,
      })
    }),
  Layer.mergeAll(
    Layer.succeed(Db, db),
    Layer.succeed(MasterKeys, { current: master }),
    Layer.succeed(Wrapping, wrapping),
  ),
)
