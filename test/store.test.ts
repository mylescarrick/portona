import { expect } from "bun:test"
import { Duration, Effect, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { importMasterKey, MasterKeys } from "../src/crypto"
import { AUDIT_RETENTION_DAYS, Db, deleteOldAudit, setSecret, writeAudit } from "../src/store"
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
