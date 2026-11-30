import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { join } from "node:path"
import { backupSecrets, Backups, BACKUP_RETENTION_DAYS, deleteOldBackups } from "../src/backup"
import { decrypt, importMasterKey, MasterKeys } from "../src/crypto"
import { Db, listFederations, loadBundle, setDetails, setFederation, setSecret } from "../src/store"
import { effect, TEST_START } from "./effect"
import { FIXTURE_KEYS } from "./fixtures/keys"
import { startMiniflare } from "./miniflare"

const restoreCli = join(import.meta.dir, "../bin/portona-restore.ts")

// A backup taken by the cron restores, with the CLI a deployment runs, into an
// empty D1, and every value decrypts, including rows from a previous key.

const source = await startMiniflare()
const target = await startMiniflare()
const frozenTarget = await startMiniflare()
const frozenV041Target = await startMiniflare()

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
      expect(JSON.parse(text)).toMatchObject({ format: "portona-backup/1", key_id: newKey.id })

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
