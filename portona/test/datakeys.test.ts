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
import { backfill } from "../src/backfill"
import { exchange } from "../src/exchange"
import { retireBatch } from "../src/ledger"
import { Access, loadAccess } from "../src/policies"
import { Db, deleteSecret, loadBundle, reencryptSecrets, setDetails, setSecret } from "../src/store"
import { effect, TEST_START } from "./effect"
import { AUDIENCE, sign, TestJwks, TEST_POLICIES, validClaims } from "./issuer"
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

// M3 phase 3: the backfill copies legacy rows of ledger environments to
// secrets_v2, and once an environment is fully copied, exchanges read the
// copies. Each test has its own environments and its own configuration, since
// a backfill pass covers every configured environment.
describe("the backfill", () => {
  const amp = TEST_POLICIES["acme/sync"]
  // A configuration of the given environments, each with an Amp grant, plus
  // any PORTONA_POLICIES bundles.
  const configured = (environments: Record<string, string>, policies: Array<string> = []) =>
    Layer.effect(
      Access,
      loadAccess(Object.fromEntries(policies.map((bundle) => [bundle, amp])), {
        environments: Object.fromEntries(
          Object.entries(environments).map(([name, id]) => [name, { id }]),
        ),
        grants: Object.fromEntries(
          Object.keys(environments).map((name) => [
            name.replace("/", "-"),
            { environment: name, principal: amp, permission: "fetch", note: "test" },
          ]),
        ),
      }),
    )
  const fill = (limit?: number) => backfill("ops", limit)
  // As a release before 0.6, or one without the wrapping key, writes.
  const legacyWrite = (bundle: string, name: string, value: string) =>
    setSecret({ bundle, name, value, actor: "old" }).pipe(Effect.provide(base))
  const fetch = (environment: string, names?: Array<string>) =>
    Effect.gen(function* () {
      const token = yield* Effect.promise(() => sign(validClaims(TEST_START)))
      const { secrets } = yield* exchange({ token, environment, names, audience: AUDIENCE })
      return secrets
    }).pipe(Effect.provide(TestJwks))
  // Overwrites a stored ciphertext, keeping its row's version and IV.
  const corrupt = (table: "secrets" | "secrets_v2", where: string, ...params: Array<string>) =>
    Effect.promise(() =>
      db
        .prepare(`update ${table} set ciphertext = randomblob(length(ciphertext)) where ${where}`)
        .bind(...params)
        .run(),
    )

  effect(
    "copies an environment a pass at a time, keeps writes made between passes, then switches its reads",
    () =>
      Effect.gen(function* () {
        for (const name of ["A", "B", "C"]) yield* legacyWrite("fill/app", name, `${name}-1`)

        const first = yield* fill(2)
        expect(first).toMatchObject({ copied: 2, remaining: 1, refused: [], switched: [] })
        // Between passes, a dual write to a copied row and a legacy-only write
        // to the other copied one.
        yield* setSecret({
          bundle: "fill/app",
          name: "A",
          value: "A-2",
          actor: "a",
          environment_id: "env_fillapp0001",
        })
        yield* legacyWrite("fill/app", "B", "B-2")

        const second = yield* fill(2)
        expect(second).toMatchObject({ copied: 2, remaining: 0, switched: ["fill/app"] })
        const again = yield* fill(2)
        expect(again).toMatchObject({ copied: 0, remaining: 0, switched: [] })

        // One copy per name, each of the current value and version.
        expect((yield* v2Rows("env_fillapp0001")).map((r) => [r.name, r.version])).toEqual([
          ["A", 2],
          ["B", 2],
          ["C", 1],
        ])
        for (const [name, value] of [
          ["A", "A-2"],
          ["B", "B-2"],
          ["C", "C-1"],
        ]) {
          expect(yield* readV2("env_fillapp0001", name)).toBe(value)
        }
        expect(yield* fetch("fill/app")).toEqual({ A: "A-2", B: "B-2", C: "C-1" })
      }),
    Layer.merge(withWrapping, configured({ "fill/app": "env_fillapp0001" })),
  )

  effect(
    "never overwrites a write that lands while it copies with the value it read before",
    () =>
      Effect.gen(function* () {
        yield* legacyWrite("fill/race", "T", "old")
        // A dual write lands after the backfill read the row and before its
        // copy commits.
        let raced = false
        const racing = new Proxy(db, {
          get: (target, prop) =>
            prop === "batch"
              ? async (statements: Array<D1PreparedStatement>) => {
                  if (!raced) {
                    raced = true
                    await Effect.runPromise(
                      setSecret({
                        bundle: "fill/race",
                        name: "T",
                        value: "new",
                        actor: "a",
                        environment_id: "env_fillrace001",
                      }).pipe(Effect.provide(withWrapping)),
                    )
                  }
                  return target.batch(statements)
                }
              : (Reflect.get(target, prop) as unknown),
        })
        const result = yield* fill().pipe(Effect.provideService(Db, racing))
        expect(raced).toBe(true)
        expect(result).toMatchObject({ copied: 0, remaining: 0, switched: ["fill/race"] })
        expect(yield* readV2("env_fillrace001", "T")).toBe("new")
        expect(yield* fetch("fill/race")).toEqual({ T: "new" })
      }),
    Layer.merge(withWrapping, configured({ "fill/race": "env_fillrace001" })),
  )

  effect(
    "quarantines rows outside the ledger and refuses a mismatched environment, copying neither",
    () =>
      Effect.gen(function* () {
        yield* legacyWrite("fill/policy", "P", "p")
        yield* legacyWrite("fill/orphan", "O", "o")
        // The ledger holds fill/moved under another ID than the configuration.
        yield* live("env_fillmoved01", "fill/moved")
        yield* legacyWrite("fill/moved", "M", "m")

        const result = yield* fill().pipe(
          Effect.provide(configured({ "fill/moved": "env_fillmoved02" }, ["fill/policy"])),
        )
        expect(result.copied).toBe(0)
        expect(result.refused).toEqual([
          { bundle: "fill/moved", name: "M", reason: "environment_mismatch" },
        ])
        expect(result.quarantined.filter((q) => q.bundle.startsWith("fill/"))).toEqual([
          { bundle: "fill/orphan", secrets: 1 },
          { bundle: "fill/policy", secrets: 1 },
        ])
        expect(result.switched).toEqual([])
        for (const id of ["env_fillmoved01", "env_fillmoved02"]) {
          expect(yield* dataKeys(id)).toEqual([])
          expect(yield* v2Rows(id)).toEqual([])
        }

        // Moving the bundle to PORTONA_ACCESS, with an ID, is what adopts it.
        const moved = yield* fill().pipe(
          Effect.provide(configured({ "fill/policy": "env_fillpolicy1" })),
        )
        expect(moved).toMatchObject({ copied: 1, switched: ["fill/policy"] })
        expect(yield* readV2("env_fillpolicy1", "P")).toBe("p")
      }),
    withWrapping,
  )

  effect(
    "after the switch, a value comes from its copy only while the copy is of the legacy row",
    () =>
      Effect.gen(function* () {
        for (const name of ["A", "B", "C"]) yield* legacyWrite("fill/read", name, `${name}-1`)
        const wrapped = Effect.provideService(Wrapping, wrapping)
        expect((yield* wrapped(fill())).switched).toEqual(["fill/read"])

        // A legacy ciphertext that no longer decrypts: the copy is what's read.
        yield* corrupt("secrets", "bundle = ? and name = ?", "fill/read", "A")
        // An earlier release deletes and recreates B, writing `secrets` alone:
        // B's copy is of the same version but stale, so the legacy row is read.
        yield* deleteSecret({ bundle: "fill/read", name: "B", actor: "old" })
        yield* legacyWrite("fill/read", "B", "B-2")
        // A copy that fails to decrypt: the legacy row is read.
        yield* corrupt("secrets_v2", "environment_id = ? and name = ?", "env_fillread001", "C")

        expect(yield* wrapped(fetch("fill/read"))).toEqual({ A: "A-1", B: "B-2", C: "C-1" })
        // Without the wrapping key, every value is the legacy row's, and A's
        // no longer decrypts.
        expect(yield* Effect.flip(fetch("fill/read", ["A"]))).toMatchObject({
          _tag: "DecryptFailed",
          name: "A",
        })
      }).pipe(
        // Re-encryption reads every row, so leave none that can't decrypt.
        Effect.ensuring(
          Effect.promise(() => db.prepare("delete from secrets where bundle = 'fill/read'").run()),
        ),
      ),
    Layer.merge(base, configured({ "fill/read": "env_fillread001" })),
  )
})
