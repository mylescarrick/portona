import { expect } from "bun:test"
import { Duration, Effect, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { importWrappingKey, Wrapping, type WrappingKey } from "../src/crypto"
import { recordEnvironment } from "../src/ledger"
import {
  AUDIT_RETENTION_DAYS,
  Db,
  decryptor,
  deleteOldAudit,
  deleteSecret,
  loadSecrets,
  rewrapDataKeys,
  rotateDataKey,
  setSecret,
  writeAudit,
} from "../src/store"
import { effect } from "./effect"
import { envId } from "./issuer"
import { startMiniflare } from "./miniflare"

const { db } = await startMiniflare()
const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const [oldKey, newKey] = await Effect.runPromise(
  Effect.all([importWrappingKey(randomKey(), "urn:t"), importWrappingKey(randomKey(), "urn:t")]),
)
const withKeys = (current: WrappingKey, previous?: WrappingKey, database: D1Database = db) =>
  Layer.merge(Layer.succeed(Db, database), Layer.succeed(Wrapping, { current, previous }))
const layer = withKeys(oldKey)

// Each test writes to its own environment, recorded live in the ledger.
const live = (bundle: string) =>
  Effect.as(recordEnvironment(envId(bundle), bundle), { bundle, environment_id: envId(bundle) })
const set = (env: { bundle: string; environment_id: string }, name: string, value: string) =>
  setSecret({ ...env, name, value, actor: "x" })
const read = (env: { bundle: string; environment_id: string }) =>
  Effect.gen(function* () {
    const open = decryptor()
    const rows = yield* loadSecrets(env.environment_id, env.bundle)
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(open(row), (value) => ({
        name: row.name,
        version: row.version,
        data_key_version: row.data_key_version,
        value,
      })),
    )
  })
const dataKeys = (environmentId: string) =>
  Effect.promise(async () => {
    const { results } = await db
      .prepare(
        "select version, state, wrapping_key_id from data_keys where environment_id = ? order by version",
      )
      .bind(environmentId)
      .all()
    return results
  })

effect(
  "concurrent writes to one secret each get their own version and audit row",
  () =>
    Effect.gen(function* () {
      const env = yield* live("acme/race")
      const results = yield* Effect.all([set(env, "TOKEN", "a"), set(env, "TOKEN", "b")], {
        concurrency: 2,
      })
      expect(results.map((r) => r.version).sort()).toEqual([1, 2])
      expect((yield* read(env)).map((r) => r.version)).toEqual([2])
      const audits = yield* Effect.promise(() =>
        db.prepare("select count(*) as n from audit where bundle = 'acme/race'").first(),
      )
      expect(audits).toEqual({ n: 2 })
    }),
  layer,
)

effect(
  "writes go only to an environment the ledger holds live under that name",
  () =>
    Effect.gen(function* () {
      const env = yield* live("acme/live")
      // Unrecorded, and recorded under another name.
      for (const other of [
        { bundle: "acme/nope", environment_id: envId("acme/nope") },
        { bundle: "acme/other", environment_id: env.environment_id },
      ]) {
        const exit = yield* Effect.exit(set(other, "A", "a"))
        expect(exit._tag).toBe("Failure")
      }
      const rows = yield* Effect.promise(() =>
        db
          .prepare("select count(*) as n from secrets where environment_id in (?, ?)")
          .bind(envId("acme/nope"), env.environment_id)
          .first(),
      )
      expect(rows).toEqual({ n: 0 })
      // Nor a data key for the unrecorded ID.
      const keys = yield* dataKeys(envId("acme/nope"))
      expect(keys).toEqual([])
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

effect(
  "a data-key rotation re-encrypts every secret under a new key, keeps their versions, and deletes the old key",
  () =>
    Effect.gen(function* () {
      const env = yield* live("acme/rotate")
      yield* set(env, "A", "a-1")
      yield* set(env, "A", "a-2")
      yield* set(env, "B", "b-1")
      const result = yield* rotateDataKey({ ...env, actor: "admin" })
      expect(result).toEqual({ version: 2, rotated: 2, remaining: 0 })
      expect(yield* read(env)).toEqual([
        { name: "A", version: 2, data_key_version: 2, value: "a-2" },
        { name: "B", version: 1, data_key_version: 2, value: "b-1" },
      ])
      expect(yield* dataKeys(env.environment_id)).toEqual([
        { version: 2, state: "active", wrapping_key_id: oldKey.id },
      ])
      // New writes use the new key.
      yield* set(env, "C", "c-1")
      expect((yield* read(env)).find((r) => r.name === "C")?.data_key_version).toBe(2)
    }),
  layer,
)

effect(
  "a write racing a data-key rotation lands under the new data key, never the deleted one",
  () =>
    Effect.gen(function* () {
      const env = yield* live("acme/race-set")
      yield* set(env, "B", "b-1")
      let raced = false
      // The rotation runs after the write loaded data key 1, before it writes.
      const racing = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop !== "batch") return Reflect.get(target, prop, receiver) as unknown
          return async (statements: D1PreparedStatement[]) => {
            if (!raced) {
              raced = true
              await Effect.runPromise(
                rotateDataKey({ ...env, actor: "admin" }).pipe(Effect.provide(withKeys(oldKey))),
              )
            }
            return target.batch(statements)
          }
        },
      })
      yield* setSecret({ ...env, name: "B", value: "b-2", actor: "admin" }).pipe(
        Effect.provide(withKeys(oldKey, undefined, racing)),
      )
      expect(raced).toBe(true)
      expect(yield* read(env)).toEqual([
        { name: "B", version: 2, data_key_version: 2, value: "b-2" },
      ])
    }),
  layer,
)

// Runs a data-key rotation of one secret with `race` landing after the
// rotation has read the row and before it writes it. Returns the result and
// the rows afterwards.
const rotateRacing = (
  bundle: string,
  race: (env: {
    bundle: string
    environment_id: string
  }) => Effect.Effect<unknown, unknown, Db | Wrapping>,
) =>
  Effect.gen(function* () {
    const env = yield* live(bundle)
    yield* set(env, "B", "b-1")
    let raced = false
    let batches = 0
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "batch") return Reflect.get(target, prop, receiver) as unknown
        return async (statements: D1PreparedStatement[]) => {
          // The first batch makes the new key; the second writes the secret.
          if (!raced && statements.length === 2 && batches++ === 1) {
            raced = true
            await Effect.runPromise(race(env).pipe(Effect.provide(withKeys(oldKey))))
          }
          return target.batch(statements)
        }
      },
    })
    const result = yield* rotateDataKey({ ...env, actor: "admin" }).pipe(
      Effect.provide(withKeys(oldKey, undefined, racing)),
    )
    expect(raced).toBe(true)
    return { result, after: yield* read(env) }
  })

effect(
  "an update racing a data-key rotation wins, and the rotation leaves its row alone",
  () =>
    Effect.gen(function* () {
      const { result, after } = yield* rotateRacing("acme/race2", (env) => set(env, "B", "b-2"))
      expect(result).toMatchObject({ rotated: 0, remaining: 0 })
      expect(after).toEqual([{ name: "B", version: 2, data_key_version: 2, value: "b-2" }])
    }),
  layer,
)

effect(
  "a secret deleted and recreated during a data-key rotation keeps its new value",
  () =>
    Effect.gen(function* () {
      // The recreated row has the same version as the one read.
      const { result, after } = yield* rotateRacing("acme/race3", (env) =>
        Effect.andThen(deleteSecret({ ...env, name: "B", actor: "y" }), set(env, "B", "b-new")),
      )
      expect(result).toMatchObject({ rotated: 0, remaining: 0 })
      expect(after).toEqual([{ name: "B", version: 1, data_key_version: 2, value: "b-new" }])
    }),
  layer,
)

effect(
  "a re-wrap moves every data key to the current wrapping key, so the previous one can go",
  () =>
    Effect.gen(function* () {
      const env = yield* live("acme/rewrap")
      yield* set(env, "A", "a-1")
      const values = yield* read(env)
      const before = yield* Effect.exit(read(env).pipe(Effect.provide(withKeys(newKey))))
      expect(before._tag).toBe("Failure")

      const result = yield* rewrapDataKeys("admin").pipe(Effect.provide(withKeys(newKey, oldKey)))
      expect(result.rewrapped).toBeGreaterThanOrEqual(1)
      expect(result.remaining).toBe(0)
      // The same values, readable with the new key alone.
      expect(yield* read(env).pipe(Effect.provide(withKeys(newKey)))).toEqual(values)
      expect(yield* rewrapDataKeys("admin").pipe(Effect.provide(withKeys(newKey, oldKey)))).toEqual(
        { rewrapped: 0, remaining: 0 },
      )
    }),
  layer,
)
