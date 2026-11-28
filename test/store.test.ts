import { expect } from "bun:test"
import { Duration, Effect, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { decrypt, importMasterKey, MasterKeys } from "../src/crypto"
import {
  AUDIT_RETENTION_DAYS,
  Db,
  deleteOldAudit,
  deleteSecret,
  loadBundle,
  reencryptSecrets,
  setSecret,
  writeAudit,
} from "../src/store"
import { effect } from "./effect"
import { startMiniflare } from "./miniflare"

const { db } = await startMiniflare()
const masterKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const layer = Layer.mergeAll(
  Layer.succeed(Db, db),
  Layer.effect(
    MasterKeys,
    Effect.map(importMasterKey(masterKey), (current) => ({ current })),
  ),
)

effect(
  "concurrent writes to one secret each get their own version and audit row",
  () =>
    Effect.gen(function* () {
      const write = (value: string) =>
        setSecret({ bundle: "acme/race", name: "TOKEN", value, actor: "admin" })
      const results = yield* Effect.all([write("a"), write("b"), write("c")], { concurrency: 3 })
      expect(results.map((r) => r.version).sort()).toEqual([1, 2, 3])
      const row = yield* Effect.promise(() =>
        db.prepare("select version from secrets where bundle = 'acme/race'").first(),
      )
      expect(row).toEqual({ version: 3 })
      const audits = yield* Effect.promise(() =>
        db.prepare("select count(*) as n from audit where bundle = 'acme/race'").first(),
      )
      expect(audits).toEqual({ n: 3 })
    }),
  layer,
)

effect(
  "the daily cleanup drops audit rows older than the retention period, and only those",
  () =>
    Effect.gen(function* () {
      const write = (bundle: string) =>
        writeAudit({ actor: "a", action: "exchange", bundle, names: [], outcome: "expired" })
      yield* write("acme/old")
      yield* TestClock.adjust(Duration.days(2))
      yield* write("acme/recent")
      yield* TestClock.adjust(Duration.days(AUDIT_RETENTION_DAYS - 1))
      yield* deleteOldAudit()
      const rows = yield* Effect.promise(() =>
        db.prepare("select bundle from audit where bundle in ('acme/old', 'acme/recent')").all(),
      )
      expect(rows.results).toEqual([{ bundle: "acme/recent" }])
    }),
  layer,
)

const oldKey = await Effect.runPromise(importMasterKey(masterKey))
const newKey = await Effect.runPromise(
  importMasterKey(btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))),
)
const withKeys = (keys: MasterKeys["Service"], database: D1Database = db) =>
  Layer.merge(Layer.succeed(Db, database), Layer.succeed(MasterKeys, keys))
const readValue = (bundle: string, name: string) =>
  Effect.gen(function* () {
    const row = (yield* loadBundle(bundle)).find((r) => r.name === name)!
    return { version: row.version, key_id: row.key_id, value: yield* decrypt(row, row) }
  })

effect(
  "re-encryption moves rows to the current key and keeps their versions",
  () =>
    Effect.gen(function* () {
      yield* setSecret({ bundle: "acme/rotate", name: "A", value: "a-1", actor: "x" }).pipe(
        Effect.provide(withKeys({ current: oldKey })),
      )
      yield* setSecret({ bundle: "acme/rotate", name: "A", value: "a-2", actor: "x" }).pipe(
        Effect.provide(withKeys({ current: oldKey })),
      )
      const result = yield* reencryptSecrets("admin").pipe(
        Effect.provide(withKeys({ current: newKey, previous: oldKey })),
      )
      expect(result.reencrypted).toBeGreaterThanOrEqual(1)
      // Readable with the new key alone, so the old one can be retired.
      const after = yield* readValue("acme/rotate", "A").pipe(
        Effect.provide(withKeys({ current: newKey })),
      )
      expect(after).toEqual({ version: 2, key_id: newKey.id, value: "a-2" })
      const again = yield* reencryptSecrets("admin").pipe(
        Effect.provide(withKeys({ current: newKey, previous: oldKey })),
      )
      expect(again).toEqual({ reencrypted: 0, remaining: 0 })
    }),
  layer,
)

// Runs re-encryption over one row on the old key, with `race` landing after
// re-encryption has read the row and before it writes, through a Worker
// still on the old key, as happens while a rotation deploys. Returns the
// result and the row afterwards.
const reencryptRacing = (bundle: string, race: Effect.Effect<unknown, unknown, Db | MasterKeys>) =>
  Effect.gen(function* () {
    // Only this row is on the old key.
    yield* reencryptSecrets("admin").pipe(
      Effect.provide(withKeys({ current: newKey, previous: oldKey })),
    )
    yield* setSecret({ bundle, name: "B", value: "b-1", actor: "x" }).pipe(
      Effect.provide(withKeys({ current: oldKey })),
    )
    let raced = false
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "batch") return Reflect.get(target, prop, receiver) as unknown
        return async (statements: D1PreparedStatement[]) => {
          if (!raced) {
            raced = true
            await Effect.runPromise(race.pipe(Effect.provide(withKeys({ current: oldKey }))))
          }
          return target.batch(statements)
        }
      },
    })
    const result = yield* reencryptSecrets("admin").pipe(
      Effect.provide(withKeys({ current: newKey, previous: oldKey }, racing)),
    )
    expect(raced).toBe(true)
    const after = yield* readValue(bundle, "B").pipe(
      Effect.provide(withKeys({ current: newKey, previous: oldKey })),
    )
    return { result, after }
  })

effect(
  "an update racing re-encryption wins, and re-encryption leaves its row alone",
  () =>
    Effect.gen(function* () {
      const { result, after } = yield* reencryptRacing(
        "acme/race2",
        setSecret({ bundle: "acme/race2", name: "B", value: "b-2", actor: "y" }),
      )
      expect(result).toEqual({ reencrypted: 0, remaining: 1 })
      expect(after).toEqual({ version: 2, key_id: oldKey.id, value: "b-2" })
    }),
  layer,
)

effect(
  "a secret deleted and recreated during re-encryption keeps its new value",
  () =>
    Effect.gen(function* () {
      // The recreated row has the same version and key id as the one read.
      const { result, after } = yield* reencryptRacing(
        "acme/race3",
        Effect.andThen(
          deleteSecret({ bundle: "acme/race3", name: "B", actor: "y" }),
          setSecret({ bundle: "acme/race3", name: "B", value: "b-new", actor: "y" }),
        ),
      )
      expect(result).toEqual({ reencrypted: 0, remaining: 1 })
      expect(after).toEqual({ version: 1, key_id: oldKey.id, value: "b-new" })
    }),
  layer,
)
