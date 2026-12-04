import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { join } from "node:path"
import { backupSecrets, Backups, BACKUP_RETENTION_DAYS, deleteOldBackups } from "../src/backup"
import { importWrappingKey, Wrapping, type WrappingKey } from "../src/crypto"
import { recordEnvironment } from "../src/ledger"
import {
  Db,
  decryptor,
  listFederations,
  loadSecrets,
  setDetails,
  setFederation,
  setSecret,
} from "../src/store"
import { effect, TEST_START } from "./effect"
import { envId } from "./issuer"
import { startMiniflare } from "./miniflare"

const restoreCli = join(import.meta.dir, "../bin/portona-restore.ts")

type Batch = Array<{ sql: string; params: string[] }>
// Turns a backup's text into its restore batch with the CLI, as a deployment would.
const restoreWithCli = async (text: string) => {
  const file = `${process.env.TMPDIR ?? "/tmp"}/portona-backup-${crypto.randomUUID()}.json`
  await Bun.write(file, text)
  const cli = Bun.spawnSync(["bun", restoreCli, file])
  return {
    code: cli.exitCode,
    batch: cli.exitCode === 0 ? (JSON.parse(cli.stdout.toString()) as Batch) : [],
    stdout: cli.stdout.toString(),
    stderr: cli.stderr.toString(),
  }
}
const runBatch = (db: D1Database, batch: Batch) =>
  Effect.promise(() => db.batch(batch.map((q) => db.prepare(q.sql).bind(...q.params))))

const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const [wrapOne, wrapTwo] = await Effect.runPromise(
  Effect.all([
    importWrappingKey(randomKey(), "urn:portona:test"),
    importWrappingKey(randomKey(), "urn:portona:test"),
  ]),
)
const keysFor = (db: D1Database, current: WrappingKey, previous?: WrappingKey) =>
  Layer.merge(Layer.succeed(Db, db), Layer.succeed(Wrapping, { current, previous }))

const ONE = { bundle: "acme/sync", environment_id: envId("acme/sync") }
const TWO = { bundle: "acme/other", environment_id: envId("acme/other") }
const set = (env: typeof ONE, name: string, value: string) =>
  setSecret({ ...env, name, value, actor: "admin@acme.test" })

// Every value of an environment, as an exchange reads it.
const readAll = (env: typeof ONE) =>
  Effect.gen(function* () {
    const open = decryptor()
    const values: Record<string, string> = {}
    for (const row of yield* loadSecrets(env.environment_id, env.bundle)) {
      values[`${row.name}@${row.version}`] = yield* open(row)
    }
    return values
  })

// A backup taken mid wrapping-key rotation, from its own database: acme/sync's
// data key is wrapped by the first wrapping key, acme/other's by the second.
// Taken once.
const source = await startMiniflare()
const emptyTarget = await startMiniflare()
const inPlaceTarget = await startMiniflare()
const renamedTarget = await startMiniflare()
const taken = await Effect.runPromise(
  Effect.gen(function* () {
    yield* TestClock.setTime(TEST_START)
    yield* recordEnvironment(ONE.environment_id, ONE.bundle)
    yield* recordEnvironment(TWO.environment_id, TWO.bundle)
    yield* set(ONE, "OLD_TOKEN", "old-plaintext")
    yield* set(ONE, "NEW_TOKEN", "new-plaintext ✓").pipe(
      Effect.provide(keysFor(source.db, wrapTwo, wrapOne)),
    )
    yield* set(TWO, "TOKEN", "third-plaintext").pipe(
      Effect.provide(keysFor(source.db, wrapTwo, wrapOne)),
    )
    yield* setDetails({
      ...ONE,
      name: "NEW_TOKEN",
      owner: "Ops",
      expires_at: "2027-06-30",
      notes: "Issued in the provider's settings",
      actor: "admin@acme.test",
    })
    yield* setFederation({
      ...TWO,
      name: "entra-graph",
      provider: "entra",
      issuer: "https://token.actions.githubusercontent.com",
      subject: "repo:acme/webapp:environment:production",
      reference: "Entra app 0000",
      owner: null,
      verified: true,
      actor: "admin@acme.test",
    })
    const { key, secrets } = yield* backupSecrets()
    return {
      key,
      secrets,
      text: yield* Effect.promise(async () => (await source.backups.get(key))!.text()),
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        keysFor(source.db, wrapOne),
        // Miniflare types R2 with its own fetch types; the binding is the same.
        Layer.succeed(Backups, source.backups as unknown as R2Bucket),
        TestClock.layer(),
      ),
    ),
  ),
)

effect(
  "a backup restores into an empty database, and each value decrypts under its own wrapping key",
  () =>
    Effect.gen(function* () {
      const { key, secrets, text } = taken
      expect(key).toBe(`backups/${new Date(TEST_START).toISOString().slice(0, 10)}.json`)
      expect(secrets).toBe(3)
      for (const value of ["old-plaintext", "new-plaintext", "third-plaintext"])
        expect(text).not.toContain(value)
      expect(JSON.parse(text)).toMatchObject({
        format: "portona-backup/3",
        wrapping_key_ids: [wrapOne.id, wrapTwo.id].sort(),
      })

      const { batch, stderr } = yield* Effect.promise(() => restoreWithCli(text))
      // `cf d1 query --batch` takes string parameters only.
      expect(batch.flatMap((q) => q.params).every((p) => typeof p === "string")).toBe(true)
      // What the restore needs, named before it runs.
      expect(stderr).toContain(`wrapped with ${[wrapOne.id, wrapTwo.id].sort().join(", ")}`)
      const { db } = emptyTarget
      yield* runBatch(db, batch)

      const keys = keysFor(db, wrapTwo, wrapOne)
      expect(yield* readAll(ONE).pipe(Effect.provide(keys))).toEqual({
        "NEW_TOKEN@1": "new-plaintext ✓",
        "OLD_TOKEN@1": "old-plaintext",
      })
      expect(yield* readAll(TWO).pipe(Effect.provide(keys))).toEqual({
        "TOKEN@1": "third-plaintext",
      })
      // acme/sync's data key is under the first wrapping key, so it can't be
      // read with the second alone.
      const without = yield* Effect.exit(readAll(ONE).pipe(Effect.provide(keysFor(db, wrapTwo))))
      expect(without._tag).toBe("Failure")

      // Inventory restores too, with nulls kept as nulls.
      const details = yield* Effect.promise(() =>
        db
          .prepare("select name, owner, expires_at, notes from secrets where environment_id = ?")
          .bind(ONE.environment_id)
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
      const federations = yield* listFederations().pipe(Effect.provideService(Db, db))
      expect(federations).toMatchObject([
        {
          bundle: "acme/other",
          name: "entra-graph",
          owner: null,
          verified_at: new Date(TEST_START).toISOString(),
        },
      ])
      const audit = yield* Effect.promise(() =>
        db.prepare("select actor, action, names from audit").all(),
      )
      expect(audit.results).toEqual([
        {
          actor: "restore",
          action: "restore",
          names: JSON.stringify([
            // Sorted by environment ID.
            `${TWO.environment_id}/TOKEN`,
            `${ONE.environment_id}/NEW_TOKEN`,
            `${ONE.environment_id}/OLD_TOKEN`,
            `federation:${TWO.environment_id}/entra-graph`,
          ]),
        },
      ])
    }),
  Layer.empty,
)

effect(
  "an in-place restore keeps the data key the database holds, and no secret it can't read",
  () =>
    Effect.gen(function* () {
      const { db } = inPlaceTarget
      // acme/sync already has a data key v1 of its own, created by a write.
      yield* Effect.andThen(
        recordEnvironment(ONE.environment_id, ONE.bundle),
        set(ONE, "LOCAL", "local"),
      ).pipe(Effect.provide(keysFor(db, wrapOne)))
      const ownKey = () =>
        Effect.promise(() =>
          db
            .prepare("select hex(wrapped) as w from data_keys where environment_id = ?")
            .bind(ONE.environment_id)
            .all()
            .then((r) => r.results),
        )
      const before = yield* ownKey()

      yield* runBatch(db, (yield* Effect.promise(() => restoreWithCli(taken.text))).batch)
      expect(yield* ownKey()).toEqual(before)
      // The backup's acme/sync secrets need its v1, which isn't this one, so
      // they're skipped; acme/other restores whole.
      const keys = keysFor(db, wrapTwo, wrapOne)
      expect(yield* readAll(ONE).pipe(Effect.provide(keys))).toEqual({ "LOCAL@1": "local" })
      expect(yield* readAll(TWO).pipe(Effect.provide(keys))).toEqual({
        "TOKEN@1": "third-plaintext",
      })
    }),
  Layer.empty,
)

effect(
  "a restore leaves no rows for an environment whose name the target gives another ID",
  () =>
    Effect.gen(function* () {
      const { db } = renamedTarget
      // The target's ledger has acme/other under a new ID, so the backup's
      // ledger row for it is skipped.
      yield* recordEnvironment("env_acmeothernew", TWO.bundle).pipe(Effect.provideService(Db, db))
      yield* runBatch(db, (yield* Effect.promise(() => restoreWithCli(taken.text))).batch)
      const count = (table: string) =>
        Effect.promise(() =>
          db
            .prepare(`select count(*) as n from ${table} where environment_id = ?`)
            .bind(TWO.environment_id)
            .first<{ n: number }>()
            .then((r) => r?.n),
        )
      for (const table of ["data_keys", "secrets", "federations"]) {
        expect(yield* count(table)).toBe(0)
      }
      expect(yield* readAll(ONE).pipe(Effect.provide(keysFor(db, wrapTwo, wrapOne)))).toEqual({
        "NEW_TOKEN@1": "new-plaintext ✓",
        "OLD_TOKEN@1": "old-plaintext",
      })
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
  Layer.succeed(Backups, source.backups as unknown as R2Bucket),
)

effect(
  "the restore CLI refuses a file that is not a format-3 backup, writing nothing",
  () =>
    Effect.promise(async () => {
      const v2 = { ...(JSON.parse(taken.text) as object), format: "portona-backup/2" }
      for (const text of [JSON.stringify({ secrets: [] }), JSON.stringify(v2)]) {
        const cli = await restoreWithCli(text)
        expect(cli.code).toBe(1)
        expect(cli.stdout).toBe("")
      }
    }),
  Layer.empty,
)
