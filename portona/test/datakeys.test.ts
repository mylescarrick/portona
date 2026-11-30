import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import {
  decrypt,
  decryptWithDataKey,
  importMasterKey,
  MasterKeys,
  unwrapDataKey,
  Wrapping,
} from "../src/crypto"
import { retireBatch } from "../src/ledger"
import { Db, deleteSecret, loadBundle, reencryptSecrets, setDetails, setSecret } from "../src/store"
import { effect } from "./effect"
import { startMiniflare } from "./miniflare"

// M3 phase 2: with a wrapping key bound, every admin write to an environment
// with an ID also writes the value under that environment's own data key
// (secrets_v2), in the same batch. `secrets` stays complete and is still
// what exchanges read. Each test uses its own environment.

const { db } = await startMiniflare()
const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const [master, newMaster, wrappingKey] = await Effect.runPromise(
  Effect.all([
    importMasterKey(randomKey()),
    importMasterKey(randomKey()),
    importMasterKey(randomKey()),
  ]),
)
const wrapping = { ...wrappingKey, audience: "urn:portona:test" }

const base = Layer.merge(Layer.succeed(Db, db), Layer.succeed(MasterKeys, { current: master }))
const withWrapping = Layer.merge(base, Layer.succeed(Wrapping, wrapping))

const live = (id: string, name: string) =>
  Effect.promise(() =>
    db
      .prepare("insert into environments (id, name, first_seen_at) values (?, ?, ?)")
      .bind(id, name, "2026-11-28T00:00:00.000Z")
      .run(),
  )

type V2Row = {
  name: string
  version: number
  data_key_version: number
  iv: ArrayBuffer
  ciphertext: ArrayBuffer
  legacy_iv: ArrayBuffer
  owner: string | null
}
const v2Rows = (id: string) =>
  Effect.promise(async () => {
    const { results } = await db
      .prepare("select * from secrets_v2 where environment_id = ? order by name")
      .bind(id)
      .all<V2Row>()
    return results
  })
const dataKeys = (id: string) =>
  Effect.promise(async () => {
    const { results } = await db
      .prepare(
        "select version, wrapping_key_id, iv, wrapped, state from data_keys where environment_id = ?",
      )
      .bind(id)
      .all<{
        version: number
        wrapping_key_id: string
        iv: ArrayBuffer
        wrapped: ArrayBuffer
        state: string
      }>()
    return results
  })

// Decrypts an environment's data-keyed copy of a name, as phase 3's reads will.
const readV2 = (id: string, name: string) =>
  Effect.gen(function* () {
    const [key] = yield* dataKeys(id)
    const row = (yield* v2Rows(id)).find((r) => r.name === name)!
    const dataKey = yield* unwrapDataKey(id, key.version, {
      wrapping_key_id: key.wrapping_key_id,
      iv: new Uint8Array(key.iv),
      wrapped: new Uint8Array(key.wrapped),
    }).pipe(Effect.provideService(Wrapping, wrapping))
    return yield* decryptWithDataKey(
      dataKey,
      { environment_id: id, name, version: row.version },
      { iv: new Uint8Array(row.iv), ciphertext: new Uint8Array(row.ciphertext) },
    )
  })

const hex = (b: ArrayBuffer | Uint8Array) => Buffer.from(new Uint8Array(b)).toString("hex")

describe("data keys, written alongside", () => {
  effect(
    "a write keeps the legacy row and its data-keyed copy in step, under one data key",
    () =>
      Effect.gen(function* () {
        yield* live("env_dualwrite1", "dual/app")
        const set = (value: string) =>
          setSecret({
            bundle: "dual/app",
            name: "TOKEN",
            value,
            actor: "a",
            environment_id: "env_dualwrite1",
          })
        yield* set("one")
        yield* set("two ✓")
        yield* setSecret({
          bundle: "dual/app",
          name: "OTHER",
          value: "other",
          actor: "a",
          environment_id: "env_dualwrite1",
        })

        // One active data key, wrapped with the wrapping key.
        const keys = yield* dataKeys("env_dualwrite1")
        expect(keys.map((k) => [k.version, k.state, k.wrapping_key_id])).toEqual([
          [1, "active", wrapping.id],
        ])
        // The copy holds the same value and version as the legacy row, and
        // points at that row's IV.
        expect(yield* readV2("env_dualwrite1", "TOKEN")).toBe("two ✓")
        const [legacy] = yield* loadBundle("dual/app", ["TOKEN"])
        expect(yield* decrypt(legacy, legacy)).toBe("two ✓")
        const v2 = (yield* v2Rows("env_dualwrite1")).find((r) => r.name === "TOKEN")!
        expect(v2.version).toBe(legacy.version)
        expect(hex(v2.legacy_iv)).toBe(hex(legacy.iv))
        // A data-keyed ciphertext is not the legacy one under another name.
        expect(hex(v2.ciphertext)).not.toBe(hex(legacy.ciphertext))

        yield* setDetails({
          bundle: "dual/app",
          name: "TOKEN",
          owner: "Ops",
          expires_at: null,
          notes: null,
          actor: "a",
          environment_id: "env_dualwrite1",
        })
        expect((yield* v2Rows("env_dualwrite1")).find((r) => r.name === "TOKEN")!.owner).toBe("Ops")

        yield* deleteSecret({
          bundle: "dual/app",
          name: "OTHER",
          actor: "a",
          environment_id: "env_dualwrite1",
        })
        expect((yield* v2Rows("env_dualwrite1")).map((r) => r.name)).toEqual(["TOKEN"])
      }),
    withWrapping,
  )

  effect(
    "a write that loses its version race writes no data-keyed copy for the lost version",
    () =>
      Effect.gen(function* () {
        yield* live("env_dualrace01", "race/app")
        yield* setSecret({
          bundle: "race/app",
          name: "T",
          value: "v1",
          actor: "a",
          environment_id: "env_dualrace01",
        })
        // Another Worker's write lands after this one reads version 1 and
        // before its batch commits: the legacy write misses, and retries.
        let raced = false
        const racing = new Proxy(db, {
          get: (target, prop) =>
            prop === "batch"
              ? async (statements: Array<D1PreparedStatement>) => {
                  if (!raced) {
                    raced = true
                    await target
                      .prepare(
                        "update secrets set version = 5 where bundle = 'race/app' and name = 'T'",
                      )
                      .run()
                  }
                  return target.batch(statements)
                }
              : (Reflect.get(target, prop) as unknown),
        })
        yield* setSecret({
          bundle: "race/app",
          name: "T",
          value: "v6",
          actor: "a",
          environment_id: "env_dualrace01",
        }).pipe(Effect.provideService(Db, racing))
        expect(raced).toBe(true)
        const [legacy] = yield* loadBundle("race/app", ["T"])
        const [v2] = yield* v2Rows("env_dualrace01")
        // The missed attempt wrote nothing; the retry wrote version 6 to both.
        expect([legacy.version, v2.version]).toEqual([6, 6])
        expect(hex(v2.legacy_iv)).toBe(hex(legacy.iv))
        expect(yield* readV2("env_dualrace01", "T")).toBe("v6")
        const sets = yield* Effect.promise(() =>
          db
            .prepare("select count(*) as n from audit where action = 'set' and bundle = 'race/app'")
            .first<{ n: number }>(),
        )
        expect(sets!.n).toBe(2)
      }),
    withWrapping,
  )

  effect(
    "writes no data key for an environment the ledger doesn't hold live under that name",
    () =>
      Effect.gen(function* () {
        // The ledger holds the ID under another name.
        yield* live("env_notlive001", "other/app")
        const result = yield* Effect.exit(
          setSecret({
            bundle: "notlive/app",
            name: "T",
            value: "v",
            actor: "a",
            environment_id: "env_notlive001",
          }),
        )
        expect(result._tag).toBe("Failure")
        expect(yield* dataKeys("env_notlive001")).toEqual([])
        expect(yield* loadBundle("notlive/app")).toEqual([])
      }),
    withWrapping,
  )

  effect(
    "without a wrapping key, writes go to the legacy table alone",
    () =>
      Effect.gen(function* () {
        yield* live("env_nowrap0001", "nowrap/app")
        yield* setSecret({
          bundle: "nowrap/app",
          name: "T",
          value: "v",
          actor: "a",
          environment_id: "env_nowrap0001",
        })
        expect((yield* loadBundle("nowrap/app")).length).toBe(1)
        expect(yield* dataKeys("env_nowrap0001")).toEqual([])
        expect(yield* v2Rows("env_nowrap0001")).toEqual([])
      }),
    base,
  )

  effect(
    "re-encrypting the legacy row keeps its data-keyed copy current",
    () =>
      Effect.gen(function* () {
        yield* live("env_reencrypt1", "reenc/app")
        yield* setSecret({
          bundle: "reenc/app",
          name: "T",
          value: "v",
          actor: "a",
          environment_id: "env_reencrypt1",
        })
        yield* reencryptSecrets("a").pipe(
          Effect.provideService(MasterKeys, { current: newMaster, previous: master }),
        )
        const [legacy] = yield* loadBundle("reenc/app")
        expect(legacy.key_id).toBe(newMaster.id)
        const [v2] = yield* v2Rows("env_reencrypt1")
        expect(hex(v2.legacy_iv)).toBe(hex(legacy.iv))
      }),
    withWrapping,
  )

  effect(
    "retiring a name deletes its data-keyed copies and data keys",
    () =>
      Effect.gen(function* () {
        yield* live("env_retiredk01", "retk/app")
        yield* setSecret({
          bundle: "retk/app",
          name: "T",
          value: "v",
          actor: "a",
          environment_id: "env_retiredk01",
        })
        const batch = retireBatch("retk/app", "2026-11-29T00:00:00.000Z", "ops")
        yield* Effect.promise(() => db.batch(batch.map((q) => db.prepare(q.sql).bind(...q.params))))
        expect(yield* v2Rows("env_retiredk01")).toEqual([])
        expect(yield* dataKeys("env_retiredk01")).toEqual([])
      }),
    withWrapping,
  )
})
