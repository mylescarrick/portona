import { describe, expect } from "bun:test"
import { Clock, Effect, Layer } from "effect"
import { restoreBatch, type Backup } from "../src/backup"
import type { Access as AccessJson } from "../src/config"
import { importMasterKey, MasterKeys } from "../src/crypto"
import { exchange } from "../src/exchange"
import { recordConfigured, retireBatch } from "../src/ledger"
import { Access, loadAccess } from "../src/policies"
import { Db, setSecret } from "../src/store"
import { effect } from "./effect"
import { AUDIENCE, sign, TEST_POLICIES, TestJwks, validClaims } from "./issuer"
import { startMiniflare } from "./miniflare"

// The environment ledger keeps a name's secrets from reaching another
// environment while secrets are still stored by name (src/ledger.ts).
// Each test uses its own environment names, since the ledger is this file's
// shared state.

const { db } = await startMiniflare()
const masterKey = await Effect.runPromise(
  importMasterKey(btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))),
)

const amp = TEST_POLICIES["acme/sync"]
// A configuration with these environments, each granted whole to Amp's test
// principal.
const accessOf = (environments: Record<string, string>) =>
  ({
    environments: Object.fromEntries(Object.entries(environments).map(([n, id]) => [n, { id }])),
    grants: Object.fromEntries(
      Object.keys(environments).map((name, i) => [
        `g${i}`,
        { environment: name, principal: amp, permission: "fetch", note: "test" },
      ]),
    ),
  }) satisfies AccessJson

const layerFor = (environments: Record<string, string>) =>
  Layer.mergeAll(
    Layer.succeed(Db, db),
    Layer.succeed(MasterKeys, { current: masterKey }),
    Layer.effect(Access, loadAccess(undefined, accessOf(environments))),
    TestJwks,
  )

const fetchAs = (environments: Record<string, string>, environment: string) =>
  Effect.gen(function* () {
    const claims = validClaims(yield* Clock.currentTimeMillis)
    const token = yield* Effect.promise(() => sign(claims))
    return yield* exchange({ token, environment, audience: AUDIENCE }).pipe(
      Effect.provide(layerFor(environments)),
    )
  })

const refusedAs = (environments: Record<string, string>, environment: string, kind: string) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(fetchAs(environments, environment))
    expect(error).toMatchObject({ _tag: "Refused", reason: "environment_mismatch", detail: kind })
  })

const seed = (bundle: string, name: string, value: string) =>
  setSecret({ bundle, name, value, actor: "seed" }).pipe(
    Effect.provide(
      Layer.merge(Layer.succeed(Db, db), Layer.succeed(MasterKeys, { current: masterKey })),
    ),
  )

const runBatch = (batch: ReadonlyArray<{ sql: string; params: ReadonlyArray<string> }>) =>
  Effect.tryPromise(() => db.batch(batch.map((q) => db.prepare(q.sql).bind(...q.params))))

const ledgerRows = (name: string) =>
  Effect.promise(async () => {
    const { results } = await db
      .prepare("select id, retired_at from environments where name = ? order by first_seen_at")
      .bind(name)
      .all<{ id: string; retired_at: string | null }>()
    return results
  })

describe("the environment ledger", () => {
  effect(
    "refuses a configuration that renames an environment, keeping its ID",
    () =>
      Effect.gen(function* () {
        yield* seed("ren/old", "TOKEN", "old-name-secret")
        yield* fetchAs({ "ren/old": "env_renamed001" }, "ren/old")
        // The new name has no secrets of its own; a mismatch must not be
        // mistaken for an empty environment either.
        yield* refusedAs({ "ren/new": "env_renamed001" }, "ren/new", "renamed")
      }),
    Layer.empty,
  )

  effect(
    "refuses a configuration that recreates a name under a new ID, so the old secrets stay put",
    () =>
      Effect.gen(function* () {
        yield* seed("rec/app", "TOKEN", "first-environment-secret")
        const first = yield* fetchAs({ "rec/app": "env_recreate01" }, "rec/app")
        expect(first.secrets).toEqual({ TOKEN: "first-environment-secret" })
        yield* refusedAs({ "rec/app": "env_recreate02" }, "rec/app", "recreated")
        // Nothing was recorded for the new ID.
        expect(yield* ledgerRows("rec/app")).toEqual([{ id: "env_recreate01", retired_at: null }])
      }),
    Layer.empty,
  )

  effect(
    "records nothing for a token whose signature fails",
    () =>
      Effect.gen(function* () {
        const claims = validClaims(yield* Clock.currentTimeMillis)
        const token = yield* Effect.promise(() => sign(claims, { key: "other" }))
        const error = yield* Effect.flip(
          exchange({ token, environment: "sig/app", audience: AUDIENCE }).pipe(
            Effect.provide(layerFor({ "sig/app": "env_unsigned01" })),
          ),
        )
        expect(error).toMatchObject({ reason: "bad_signature" })
        expect(yield* ledgerRows("sig/app")).toEqual([])
      }),
    Layer.empty,
  )

  effect(
    "after retiring, the name serves its new ID without the old secrets, and the old ID never returns",
    () =>
      Effect.gen(function* () {
        yield* seed("ret/app", "OLD_TOKEN", "retired-secret")
        yield* fetchAs({ "ret/app": "env_retire0001" }, "ret/app")
        const now = new Date(yield* Clock.currentTimeMillis).toISOString()
        yield* runBatch(retireBatch("ret/app", now, "ops@example.com"))

        const fresh = yield* fetchAs({ "ret/app": "env_retire0002" }, "ret/app")
        expect(fresh.secrets).toEqual({})
        yield* refusedAs({ "ret/other": "env_retire0001" }, "ret/other", "retired")
        const audit = yield* Effect.promise(() =>
          db
            .prepare(
              "select actor, names, outcome from audit where action = 'retire' and bundle = 'ret/app'",
            )
            .first(),
        )
        expect(audit).toEqual({
          actor: "ops@example.com",
          names: '["OLD_TOKEN"]',
          outcome: "ok:env_retire0001",
        })
      }),
    Layer.empty,
  )

  effect(
    "retiring a name the ledger doesn't hold live fails and changes nothing",
    () =>
      Effect.gen(function* () {
        yield* seed("ghost/app", "KEEP", "kept")
        const result = yield* Effect.exit(
          runBatch(retireBatch("ghost/app", "2026-12-01T00:00:00Z", "ops")),
        )
        expect(result._tag).toBe("Failure")
        const kept = yield* Effect.promise(() =>
          db
            .prepare("select count(*) as n from secrets where bundle = 'ghost/app'")
            .first<{ n: number }>(),
        )
        expect(kept?.n).toBe(1)
      }),
    Layer.empty,
  )

  effect(
    "a restore skips secrets written before their name was retired, and keeps the current ledger",
    () =>
      Effect.gen(function* () {
        // A backup taken while rst/app was env_restore001, holding its secret.
        const backup: Backup = {
          format: "portona-backup/1",
          created_at: "2026-11-20T00:00:00.000Z",
          key_id: masterKey.id,
          secrets: [
            {
              bundle: "rst/app",
              name: "OLD_TOKEN",
              version: 1,
              key_id: masterKey.id,
              iv: "00".repeat(12),
              ciphertext: "00".repeat(32),
              updated_at: "2026-11-20T00:00:00.000Z",
              updated_by: "seed",
            },
          ],
          environments: [
            {
              id: "env_restore001",
              name: "rst/app",
              first_seen_at: "2026-11-19T00:00:00.000Z",
              retired_at: null,
            },
          ],
        }
        // Since then the name was retired and recreated as env_restore002.
        yield* fetchAs({ "rst/app": "env_restore001" }, "rst/app")
        yield* runBatch(retireBatch("rst/app", "2026-11-25T00:00:00.000Z", "ops"))
        yield* fetchAs({ "rst/app": "env_restore002" }, "rst/app")

        yield* runBatch(restoreBatch(backup, "2026-11-28T00:00:00.000Z", "test"))
        const fresh = yield* fetchAs({ "rst/app": "env_restore002" }, "rst/app")
        expect(fresh.secrets).toEqual({})
        expect(yield* ledgerRows("rst/app")).toEqual([
          { id: "env_restore001", retired_at: "2026-11-25T00:00:00.000Z" },
          { id: "env_restore002", retired_at: null },
        ])
      }),
    Layer.empty,
  )

  effect(
    "the daily pass records configured environments and fails on a conflict, naming it",
    () =>
      Effect.gen(function* () {
        const record = (environments: Record<string, string>) =>
          Effect.flatMap(loadAccess(undefined, accessOf(environments)), recordConfigured).pipe(
            Effect.provideService(Db, db),
          )
        yield* record({ "cron/a": "env_cronpass01", "cron/b": "env_cronpass02" })
        expect(yield* ledgerRows("cron/b")).toEqual([{ id: "env_cronpass02", retired_at: null }])
        const exit = yield* Effect.exit(record({ "cron/a": "env_cronpass03" }))
        expect(String(exit)).toContain("cron/a (env_cronpass03) is recreated")
      }),
    Layer.empty,
  )
})
