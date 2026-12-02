import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { join } from "node:path"
import { backupSecrets, Backups, BACKUP_RETENTION_DAYS, deleteOldBackups } from "../src/backup"
import {
  decrypt,
  decryptWithDataKey,
  importMasterKey,
  MasterKeys,
  unwrapDataKey,
  Wrapping,
} from "../src/crypto"
import {
  Db,
  listFederations,
  listSecrets,
  loadBundle,
  setDetails,
  setFederation,
  setSecret,
  switchDataKeyReads,
} from "../src/store"
import { effect, TEST_START } from "./effect"
import { FIXTURE_KEYS } from "./fixtures/keys"
import { startMiniflare } from "./miniflare"

const restoreCli = join(import.meta.dir, "../bin/portona-restore.ts")

type Batch = Array<{ sql: string; params: string[] }>
// Turns a backup's text into its restore batch with the CLI, as a deployment would.
const restoreWithCli = async (text: string) => {
  const file = `${process.env.TMPDIR ?? "/tmp"}/portona-backup-${crypto.randomUUID()}.json`
  await Bun.write(file, text)
  const cli = Bun.spawnSync(["bun", restoreCli, file])
  expect(cli.exitCode).toBe(0)
  return { batch: JSON.parse(cli.stdout.toString()) as Batch, stderr: cli.stderr.toString() }
}
const runBatch = (db: D1Database, batch: Batch) =>
  Effect.promise(() => db.batch(batch.map((q) => db.prepare(q.sql).bind(...q.params))))

// A backup taken by the cron restores, with the CLI a deployment runs, into an
// empty D1, and every value decrypts, including rows from a previous key.

const source = await startMiniflare()
const target = await startMiniflare()
const frozenTarget = await startMiniflare()
const frozenV041Target = await startMiniflare()
const frozenV063Target = await startMiniflare()
const mixedTarget = await startMiniflare()
const inPlaceTarget = await startMiniflare()

const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const oldKey = await Effect.runPromise(importMasterKey(randomKey()))
const newKey = await Effect.runPromise(importMasterKey(randomKey()))

const sourceWith = (keys: MasterKeys["Service"]) =>
  Layer.mergeAll(
    Layer.succeed(Db, source.db),
    // Miniflare types R2 with its own fetch types; the binding is the same.
    Layer.succeed(Backups, source.backups as unknown as R2Bucket),
    Layer.succeed(MasterKeys, keys),
  )

const set = (bundle: string, name: string, value: string) =>
  setSecret({ bundle, name, value, actor: "admin@acme.test" })

effect(
  "a backup restores into an empty database and decrypts, across a key rotation",
  () =>
    Effect.gen(function* () {
      // Written before the rotation, under the old key.
      yield* set("acme/sync", "OLD_TOKEN", "old-plaintext").pipe(
        Effect.provide(sourceWith({ current: oldKey })),
      )
      const { key, secrets } = yield* Effect.gen(function* () {
        yield* set("acme/sync", "NEW_TOKEN", "new-plaintext ✓")
        yield* set("acme/other", "TOKEN", "third-plaintext")
        yield* setDetails({
          bundle: "acme/sync",
          name: "NEW_TOKEN",
          owner: "Ops",
          expires_at: "2027-06-30",
          notes: "Issued in the provider's settings",
          actor: "admin@acme.test",
        })
        yield* setFederation({
          bundle: "acme/other",
          name: "entra-graph",
          provider: "entra",
          issuer: "https://token.actions.githubusercontent.com",
          subject: "repo:acme/webapp:environment:production",
          reference: "Entra app 0000",
          owner: null,
          verified: true,
          actor: "admin@acme.test",
        })
        return yield* backupSecrets()
      }).pipe(Effect.provide(sourceWith({ current: newKey, previous: oldKey })))

      expect(key).toBe(`backups/${new Date(TEST_START).toISOString().slice(0, 10)}.json`)
      expect(secrets).toBe(3)
      const text = yield* Effect.promise(async () => (await source.backups.get(key))!.text())
      for (const value of ["old-plaintext", "new-plaintext", "third-plaintext"])
        expect(text).not.toContain(value)
      expect(JSON.parse(text)).toMatchObject({ format: "portona-backup/2", key_id: newKey.id })

      // Restore with the CLI, as a deployment would.
      const file = `${process.env.TMPDIR ?? "/tmp"}/portona-backup-${crypto.randomUUID()}.json`
      yield* Effect.promise(() => Bun.write(file, text))
      const cli = Bun.spawnSync(["bun", restoreCli, file])
      expect(cli.exitCode).toBe(0)
      const batch = JSON.parse(cli.stdout.toString()) as Array<{ sql: string; params: string[] }>
      // `cf d1 query --batch` takes string parameters only.
      expect(batch.flatMap((q) => q.params).every((p) => typeof p === "string")).toBe(true)
      yield* Effect.promise(() =>
        target.db.batch(batch.map((q) => target.db.prepare(q.sql).bind(...q.params))),
      )

      const restored = yield* Effect.gen(function* () {
        const values: Record<string, string> = {}
        for (const bundle of ["acme/sync", "acme/other"]) {
          for (const row of yield* loadBundle(bundle)) {
            values[`${bundle}/${row.name}@${row.version}`] = yield* decrypt(row, row)
          }
        }
        return values
      }).pipe(
        Effect.provide(
          Layer.merge(
            Layer.succeed(Db, target.db),
            Layer.succeed(MasterKeys, { current: newKey, previous: oldKey }),
          ),
        ),
      )
      expect(restored).toEqual({
        "acme/sync/NEW_TOKEN@1": "new-plaintext ✓",
        "acme/sync/OLD_TOKEN@1": "old-plaintext",
        "acme/other/TOKEN@1": "third-plaintext",
      })
      // Inventory restores too, with nulls kept as nulls.
      const details = yield* Effect.promise(() =>
        target.db
          .prepare("select name, owner, expires_at, notes from secrets where bundle = 'acme/sync'")
          .all(),
      )
      expect(details.results).toEqual([
        {
          name: "NEW_TOKEN",
          owner: "Ops",
          expires_at: "2027-06-30",
          notes: "Issued in the provider's settings",
        },
        { name: "OLD_TOKEN", owner: null, expires_at: null, notes: null },
      ])
      const federations = yield* listFederations().pipe(Effect.provideService(Db, target.db))
      expect(federations).toMatchObject([
        {
          bundle: "acme/other",
          name: "entra-graph",
          owner: null,
          verified_at: new Date(TEST_START).toISOString(),
        },
      ])
      const audit = yield* Effect.promise(() =>
        target.db.prepare("select actor, action, names from audit").all(),
      )
      expect(audit.results).toEqual([
        {
          actor: "restore",
          action: "restore",
          names: JSON.stringify([
            "acme/other/TOKEN",
            "acme/sync/NEW_TOKEN",
            "acme/sync/OLD_TOKEN",
            "federation:acme/other/entra-graph",
          ]),
        },
      ])
    }),
  Layer.empty,
)

effect(
  "the cron keeps backups for the retention period and deletes older ones",
  () =>
    Effect.gen(function* () {
      const day = (offset: number) =>
        new Date(TEST_START - offset * 86_400_000).toISOString().slice(0, 10)
      const keys = [
        `backups/${day(BACKUP_RETENTION_DAYS + 1)}.json`,
        `backups/${day(BACKUP_RETENTION_DAYS)}.json`,
        `backups/${day(1)}.json`,
        "notes/keep.txt",
      ]
      for (const key of keys) yield* Effect.promise(() => source.backups.put(key, "{}"))
      expect(yield* deleteOldBackups()).toEqual({ deleted: 1 })
      const left = (yield* Effect.promise(() => source.backups.list())).objects.map((o) => o.key)
      for (const key of keys.slice(1)) expect(left).toContain(key)
      expect(left).not.toContain(keys[0])
    }),
  sourceWith({ current: newKey }),
)

effect(
  "the restore CLI refuses a file that is not a backup",
  () =>
    Effect.promise(async () => {
      const file = `${process.env.TMPDIR ?? "/tmp"}/not-a-backup-${crypto.randomUUID()}.json`
      await Bun.write(file, JSON.stringify({ secrets: [] }))
      const cli = Bun.spawnSync(["bun", restoreCli, file])
      expect(cli.exitCode).toBe(1)
      expect(cli.stdout.toString()).toBe("")
    }),
  Layer.empty,
)

effect(
  "a backup v0.3 wrote restores into today's schema and decrypts",
  () =>
    Effect.gen(function* () {
      // Written by v0.3.0's own code and frozen: today's writer can't vouch
      // for what older releases wrote.
      const fixture = join(import.meta.dir, "fixtures/backup-v0.3.0.json")
      const cli = Bun.spawnSync(["bun", restoreCli, fixture])
      expect(cli.exitCode).toBe(0)
      const batch = JSON.parse(cli.stdout.toString()) as Array<{ sql: string; params: string[] }>
      const { db } = frozenTarget
      yield* Effect.promise(() => db.batch(batch.map((q) => db.prepare(q.sql).bind(...q.params))))

      const keys = {
        current: yield* importMasterKey(FIXTURE_KEYS.current),
        previous: yield* importMasterKey(FIXTURE_KEYS.previous),
      }
      const restored = yield* Effect.gen(function* () {
        const values: Record<string, string> = {}
        for (const bundle of ["acme/sync", "acme/deploy"]) {
          for (const row of yield* loadBundle(bundle)) {
            values[`${bundle}/${row.name}@${row.version}`] = yield* decrypt(row, row)
          }
        }
        return values
      }).pipe(Effect.provide(Layer.merge(Layer.succeed(Db, db), Layer.succeed(MasterKeys, keys))))
      expect(restored).toEqual({
        "acme/deploy/DEPLOY_KEY@1": "deploy-plaintext",
        "acme/sync/EMDASH_TOKEN@2": "emdash-v2 ✓",
        "acme/sync/OLD_TOKEN@1": "old-plaintext",
      })
      // v0.3 recorded no details, and they restore as none rather than "".
      const details = yield* Effect.promise(() =>
        db.prepare("select distinct owner, expires_at, notes from secrets").all(),
      )
      expect(details.results).toEqual([{ owner: null, expires_at: null, notes: null }])
    }),
  Layer.empty,
)

effect(
  "a backup v0.4 wrote restores its details and federations into today's schema",
  () =>
    Effect.gen(function* () {
      // Written by v0.4.1's own code: the first format with details and
      // federations, which 0.5 restores through new statements.
      const fixture = join(import.meta.dir, "fixtures/backup-v0.4.1.json")
      const cli = Bun.spawnSync(["bun", restoreCli, fixture])
      expect(cli.exitCode).toBe(0)
      const batch = JSON.parse(cli.stdout.toString()) as Array<{ sql: string; params: string[] }>
      const { db } = frozenV041Target
      yield* Effect.promise(() => db.batch(batch.map((q) => db.prepare(q.sql).bind(...q.params))))

      const keys = {
        current: yield* importMasterKey(FIXTURE_KEYS.current),
        previous: yield* importMasterKey(FIXTURE_KEYS.previous),
      }
      const rows = yield* Effect.gen(function* () {
        const values: Record<string, unknown> = {}
        for (const bundle of ["acme/sync", "acme/deploy"]) {
          for (const row of yield* loadBundle(bundle)) {
            values[`${bundle}/${row.name}`] = yield* decrypt(row, row)
          }
        }
        return values
      }).pipe(Effect.provide(Layer.merge(Layer.succeed(Db, db), Layer.succeed(MasterKeys, keys))))
      expect(rows).toEqual({
        "acme/deploy/DEPLOY_KEY": "deploy-plaintext",
        "acme/sync/EMDASH_TOKEN": "emdash-v2 ✓",
        "acme/sync/OLD_TOKEN": "old-plaintext",
      })
      const details = yield* Effect.promise(() =>
        db.prepare("select name, owner, expires_at, notes from secrets order by name").all(),
      )
      expect(details.results).toEqual([
        { name: "DEPLOY_KEY", owner: null, expires_at: null, notes: null },
        {
          name: "EMDASH_TOKEN",
          owner: "Ops",
          expires_at: "2027-06-30",
          notes: "Rotate with the CMS",
        },
        { name: "OLD_TOKEN", owner: null, expires_at: null, notes: null },
      ])
      const federations = yield* Effect.promise(() =>
        db
          .prepare("select bundle, name, provider, subject, owner, verified_at from federations")
          .all(),
      )
      expect(federations.results).toEqual([
        {
          bundle: "acme/deploy",
          name: "AZURE",
          provider: "entra",
          subject: "repo:acme/app:environment:production",
          owner: "Platform",
          verified_at: "2026-11-30T02:15:13.352Z",
        },
      ])
    }),
  Layer.empty,
)

// M3 phase 4: a format-2 backup during the transition. Master-key rows under
// two master keys, and data-keyed copies under two wrapping keys: mid/one's
// data key is wrapped by the first, mid/two's by the second, as after the
// wrapping key changed. Taken once, from its own database.
const mixed = await (async () => {
  const { db, backups } = await startMiniflare()
  const run = <A, E>(
    effect: Effect.Effect<A, E, Db | MasterKeys | Wrapping | Backups>,
    keys: MasterKeys["Service"],
    wrapping: Wrapping["Service"],
  ) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(Db, db),
            Layer.succeed(Backups, backups as unknown as R2Bucket),
            Layer.succeed(MasterKeys, keys),
            Layer.succeed(Wrapping, wrapping),
          ),
        ),
      ),
    )
  const [wrapOne, wrapTwo] = await Promise.all(
    [randomKey(), randomKey()].map(async (k) => ({
      ...(await Effect.runPromise(importMasterKey(k))),
      audience: "urn:portona:test",
    })),
  )
  for (const [id, name] of [
    ["env_mixedone01", "mid/one"],
    ["env_mixedtwo02", "mid/two"],
  ]) {
    await db
      .prepare("insert into environments (id, name, first_seen_at) values (?, ?, ?)")
      .bind(id, name, "2026-11-28T00:00:00.000Z")
      .run()
  }
  const write = (bundle: string, environment_id: string, name: string, value: string) =>
    setSecret({ bundle, name, value, actor: "admin@acme.test", environment_id })
  await run(write("mid/one", "env_mixedone01", "OLD", "one-old"), { current: oldKey }, wrapOne)
  const both = { current: newKey, previous: oldKey }
  await run(write("mid/one", "env_mixedone01", "NEW", "one-new ✓"), both, wrapOne)
  await run(write("mid/two", "env_mixedtwo02", "TOKEN", "two-v1"), both, wrapTwo)
  await run(write("mid/two", "env_mixedtwo02", "TOKEN", "two-v2"), both, wrapTwo)
  for (const [environment_id, bundle] of [
    ["env_mixedone01", "mid/one"],
    ["env_mixedtwo02", "mid/two"],
  ]) {
    await run(
      switchDataKeyReads({ bundle, environment_id, actor: "admin@acme.test" }),
      both,
      wrapOne,
    )
  }
  const { key } = await run(backupSecrets(), both, wrapOne)
  return { text: await (await backups.get(key))!.text(), wrapOne, wrapTwo }
})()

// Every value of an environment, read the way exchanges read once switched:
// from its data-keyed copy, unwrapped with the given wrapping key, or from the
// master-key row when it has no copy.
const readAll = (db: D1Database, bundle: string, id: string, wrapping: Wrapping["Service"]) =>
  Effect.gen(function* () {
    const values: Record<string, { value: string; from: "copy" | "row" }> = {}
    for (const row of yield* loadBundle(bundle, undefined, id)) {
      if (!row.copy) {
        values[row.name] = { value: yield* decrypt(row, row), from: "row" }
        continue
      }
      const key = yield* unwrapDataKey(id, row.copy.data_key_version, row.copy.key).pipe(
        Effect.provideService(Wrapping, wrapping),
      )
      const value = yield* decryptWithDataKey(
        key,
        { environment_id: id, name: row.name, version: row.version },
        row.copy,
      )
      // The master-key row it copies holds the same value.
      expect(yield* decrypt(row, row)).toBe(value)
      values[row.name] = { value, from: "copy" }
    }
    return values
  }).pipe(
    Effect.provide(
      Layer.merge(
        Layer.succeed(Db, db),
        Layer.succeed(MasterKeys, { current: newKey, previous: oldKey }),
      ),
    ),
  )

effect(
  "a mixed backup restores into an empty database, and each copy decrypts under its own wrapping key",
  () =>
    Effect.gen(function* () {
      const { text, wrapOne, wrapTwo } = mixed
      for (const value of ["one-old", "one-new", "two-v2"]) expect(text).not.toContain(value)
      expect(JSON.parse(text)).toMatchObject({ wrapping_key_ids: [wrapOne.id, wrapTwo.id].sort() })

      const { batch, stderr } = yield* Effect.promise(() => restoreWithCli(text))
      // What the restore needs, named before it runs.
      expect(stderr).toContain(`master key ${[oldKey.id, newKey.id].sort().join(", ")}`)
      expect(stderr).toContain(
        `3 data-keyed copies under 2 data keys, wrapped with ${[wrapOne.id, wrapTwo.id].sort().join(", ")}`,
      )
      const { db } = mixedTarget
      yield* runBatch(db, batch)

      expect(yield* readAll(db, "mid/one", "env_mixedone01", wrapOne)).toEqual({
        NEW: { value: "one-new ✓", from: "copy" },
        OLD: { value: "one-old", from: "copy" },
      })
      expect(yield* readAll(db, "mid/two", "env_mixedtwo02", wrapTwo)).toEqual({
        TOKEN: { value: "two-v2", from: "copy" },
      })
    }),
  Layer.empty,
)

effect(
  "an in-place restore keeps no copy whose data key the database holds differently",
  () =>
    Effect.gen(function* () {
      const { text, wrapOne, wrapTwo } = mixed
      const { db } = inPlaceTarget
      // mid/one already has a data key v1 of its own, created by a write.
      yield* Effect.promise(() =>
        db
          .prepare("insert into environments (id, name, first_seen_at) values (?, ?, ?)")
          .bind("env_mixedone01", "mid/one", "2026-11-28T00:00:00.000Z")
          .run(),
      )
      yield* setSecret({
        bundle: "mid/one",
        name: "LOCAL",
        value: "local",
        actor: "admin@acme.test",
        environment_id: "env_mixedone01",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(Db, db),
            Layer.succeed(MasterKeys, { current: newKey }),
            Layer.succeed(Wrapping, wrapOne),
          ),
        ),
      )
      const ownKey = yield* Effect.promise(() =>
        db
          .prepare(
            "select hex(wrapped) as w from data_keys where environment_id = 'env_mixedone01'",
          )
          .first(),
      )

      yield* runBatch(db, (yield* Effect.promise(() => restoreWithCli(text))).batch)
      // Its own key stays, and the backup's copies under the other key don't
      // come back: their rows count as not copied, for the next backfill.
      expect(
        yield* Effect.promise(() =>
          db
            .prepare(
              "select hex(wrapped) as w from data_keys where environment_id = 'env_mixedone01'",
            )
            .first(),
        ),
      ).toEqual(ownKey)
      const copied = (yield* listSecrets().pipe(Effect.provideService(Db, db))).map(
        (s) => `${s.bundle}/${s.name}:${s.data_keyed}`,
      )
      expect(copied).toEqual([
        "mid/one/LOCAL:true",
        "mid/one/NEW:false",
        "mid/one/OLD:false",
        "mid/two/TOKEN:true",
      ])
      // mid/one's switch was kept from before the restore: not switched. Its
      // values still read, from the master-key rows.
      expect(yield* readAll(db, "mid/one", "env_mixedone01", wrapOne)).toEqual({
        LOCAL: { value: "local", from: "row" },
        NEW: { value: "one-new ✓", from: "row" },
        OLD: { value: "one-old", from: "row" },
      })
      expect(yield* readAll(db, "mid/two", "env_mixedtwo02", wrapTwo)).toEqual({
        TOKEN: { value: "two-v2", from: "copy" },
      })
    }),
  Layer.empty,
)

effect(
  "a backup v0.6.3 wrote restores its ledger, retired rows included, and decrypts",
  () =>
    Effect.gen(function* () {
      // Written by v0.6.3's own code: format 1 with the ledger, the last
      // release before format 2. Its database also held data-keyed copies,
      // which format 1 left out.
      const fixture = join(import.meta.dir, "fixtures/backup-v0.6.3.json")
      const { batch } = yield* Effect.promise(async () =>
        restoreWithCli(await Bun.file(fixture).text()),
      )
      const { db } = frozenV063Target
      yield* runBatch(db, batch)
      const keys = {
        current: yield* importMasterKey(FIXTURE_KEYS.current),
        previous: yield* importMasterKey(FIXTURE_KEYS.previous),
      }
      const values = yield* Effect.gen(function* () {
        const values: Record<string, string> = {}
        for (const bundle of ["acme/sync", "acme/deploy"]) {
          for (const row of yield* loadBundle(bundle)) {
            values[`${bundle}/${row.name}@${row.version}`] = yield* decrypt(row, row)
          }
        }
        return values
      }).pipe(Effect.provide(Layer.merge(Layer.succeed(Db, db), Layer.succeed(MasterKeys, keys))))
      expect(values).toEqual({
        "acme/deploy/DEPLOY_KEY@1": "deploy-plaintext",
        "acme/sync/EMDASH_TOKEN@2": "emdash-v2 ✓",
        "acme/sync/OLD_TOKEN@1": "old-plaintext",
      })
      const ledger = yield* Effect.promise(() =>
        db
          .prepare("select id, name, retired_at, data_key_reads_at from environments order by id")
          .all(),
      )
      expect(ledger.results).toEqual([
        { id: "env_fixture0dep", name: "acme/deploy", retired_at: null, data_key_reads_at: null },
        {
          id: "env_fixture0old",
          name: "acme/deploy",
          retired_at: "2026-12-01T01:00:00.000Z",
          data_key_reads_at: null,
        },
        { id: "env_fixture0syn", name: "acme/sync", retired_at: null, data_key_reads_at: null },
      ])
    }),
  Layer.empty,
)
