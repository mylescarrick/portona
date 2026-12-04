import { Clock, Context, Effect, Schema } from "effect"
import { Db } from "./store"

// The daily backup: one snapshot of everything a restore needs, still
// encrypted, written to R2 as backups/YYYY-MM-DD.json. Format 3 (v0.7.0)
// holds the environment ledger, each environment's wrapped data keys, every
// secret under them, and every federation. It holds no key: restoring it
// needs the wrapping keys its data keys name, which only the Worker's
// secrets and the escrows hold. Earlier formats are not read: v0.7.0 is a
// fresh start.

export class Backups extends Context.Service<Backups, R2Bucket>()("portona/Backups") {}

export const BACKUP_RETENTION_DAYS = 90
const PREFIX = "backups/"

const Hex = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{2})+$/))

const EnvironmentEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  first_seen_at: Schema.String,
  retired_at: Schema.NullOr(Schema.String),
})

const DataKeyEntry = Schema.Struct({
  environment_id: Schema.String,
  version: Schema.Int,
  wrapping_key_id: Schema.String,
  iv: Hex,
  wrapped: Hex,
  state: Schema.Literals(["active", "decrypt_only"]),
  created_at: Schema.String,
})

const SecretEntry = Schema.Struct({
  environment_id: Schema.String,
  name: Schema.String,
  version: Schema.Int,
  data_key_version: Schema.Int,
  iv: Hex,
  ciphertext: Hex,
  owner: Schema.NullOr(Schema.String),
  expires_at: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
  updated_by: Schema.String,
})

const FederationEntry = Schema.Struct({
  environment_id: Schema.String,
  name: Schema.String,
  provider: Schema.String,
  issuer: Schema.String,
  subject: Schema.String,
  reference: Schema.String,
  owner: Schema.NullOr(Schema.String),
  verified_at: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
  updated_by: Schema.String,
})

export const Backup = Schema.Struct({
  format: Schema.Literal("portona-backup/3"),
  created_at: Schema.String,
  // The wrapping keys its data keys need, by id.
  wrapping_key_ids: Schema.Array(Schema.String),
  environments: Schema.Array(EnvironmentEntry),
  data_keys: Schema.Array(DataKeyEntry),
  secrets: Schema.Array(SecretEntry),
  federations: Schema.Array(FederationEntry),
})
export type Backup = typeof Backup.Type

type EnvironmentEntry = typeof EnvironmentEntry.Type
type DataKeyEntry = typeof DataKeyEntry.Type
type SecretEntry = typeof SecretEntry.Type
type FederationEntry = typeof FederationEntry.Type

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")

type Blob = ArrayBuffer | number[]
type Stored<T, K extends keyof T> = Omit<T, K> & { [P in K]: Blob }
const fromBlobs = <T extends object, K extends keyof T>(
  row: Stored<T, K>,
  keys: ReadonlyArray<K>,
) =>
  ({
    ...row,
    ...Object.fromEntries(keys.map((k) => [k, hex(new Uint8Array(row[k]))])),
  }) as T

// One snapshot, read in one batch, which D1 runs as one transaction: every
// secret, the data key it needs and the ledger row it reads by are from the
// same moment.
export const backupSecrets = Effect.fnUntraced(function* () {
  const bucket = yield* Backups
  const db = yield* Db
  const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString()
  const [environments, dataKeys, secrets, federations] = yield* Effect.promise(() =>
    db.batch([
      db.prepare("select id, name, first_seen_at, retired_at from environments order by name, id"),
      db.prepare(
        `select environment_id, version, wrapping_key_id, iv, wrapped, state, created_at
         from data_keys order by environment_id, version`,
      ),
      db.prepare(
        `select environment_id, name, version, data_key_version, iv, ciphertext,
                owner, expires_at, notes, updated_at, updated_by
         from secrets order by environment_id, name`,
      ),
      db.prepare(
        `select environment_id, name, provider, issuer, subject, reference, owner, verified_at,
                updated_at, updated_by
         from federations order by environment_id, name`,
      ),
    ]),
  )
  type Rows<T> = { results: Array<T> }
  const data_keys = (dataKeys as Rows<Stored<DataKeyEntry, "iv" | "wrapped">>).results.map((row) =>
    fromBlobs(row, ["iv", "wrapped"]),
  )
  const backup: Backup = {
    format: "portona-backup/3",
    created_at: createdAt,
    wrapping_key_ids: [...new Set(data_keys.map((k) => k.wrapping_key_id))].sort(),
    environments: (environments as Rows<EnvironmentEntry>).results,
    data_keys,
    secrets: (secrets as Rows<Stored<SecretEntry, "iv" | "ciphertext">>).results.map((row) =>
      fromBlobs(row, ["iv", "ciphertext"]),
    ),
    federations: (federations as Rows<FederationEntry>).results,
  }
  const key = `${PREFIX}${createdAt.slice(0, 10)}.json`
  yield* Effect.promise(() =>
    bucket.put(key, JSON.stringify(backup), {
      httpMetadata: { contentType: "application/json" },
    }),
  )
  return { key, secrets: backup.secrets.length }
})

// Deletes backups dated more than BACKUP_RETENTION_DAYS ago, by the date in
// their name.
export const deleteOldBackups = Effect.fnUntraced(function* () {
  const bucket = yield* Backups
  const cutoff = new Date((yield* Clock.currentTimeMillis) - BACKUP_RETENTION_DAYS * 86_400_000)
  const oldest = `${PREFIX}${cutoff.toISOString().slice(0, 10)}.json`
  const expired: Array<string> = []
  let cursor: string | undefined
  do {
    const page = yield* Effect.promise(() =>
      bucket.list({ prefix: PREFIX, ...(cursor ? { cursor } : {}) }),
    )
    expired.push(...page.objects.map((o) => o.key).filter((key) => key < oldest))
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  if (expired.length > 0) yield* Effect.promise(() => bucket.delete(expired))
  return { deleted: expired.length }
})

// The D1 batch that loads a backup, for `cf d1 query <id> --batch @file`. It
// runs as one transaction, and an audit row records the restore. Parameters
// are strings only, as `cf d1 query` takes them, so a missing detail is sent
// as "" and stored as null; no detail can be empty.
//
// - The ledger restores first, and only fills gaps: a row whose ID or live
//   name the database already has is skipped, so the current ledger wins.
// - Keys, secrets and federations restore only for an environment the target
//   ledger holds live under the backup's own ID and name. A retired ID's rows
//   belong to secrets that were let go, and a ledger row skipped because the
//   target gives its name another ID must not leave orphans for a later
//   registration to adopt.
// - A data key fills a gap only, so one the database holds stays as it is.
//   It restores as decrypt_only where the environment already has an active
//   key; the next data-key rotation moves its secrets off it.
// - A secret replaces the row of the same environment and name, but only
//   beside the exact data key it was encrypted with (same version, wrapping
//   key and wrap); otherwise it is skipped, never stored unreadable.
const liveAsBackedUp =
  "exists (select 1 from environments where id = ? and name = ? and retired_at is null)"

export const restoreBatch = (backup: Backup, restoredAt: string, source: string) => {
  const nameOf = new Map(backup.environments.map((e) => [e.id, e.name]))
  // An ID the backup's ledger lacks matches no live row.
  const pair = (id: string) => [id, nameOf.get(id) ?? ""]
  const wrapOf = new Map(backup.data_keys.map((k) => [`${k.environment_id}\0${k.version}`, k]))
  return [
    ...backup.environments.map((row) => ({
      sql: `insert or ignore into environments (id, name, first_seen_at, retired_at)
          values (?, ?, ?, nullif(?, ''))`,
      params: [row.id, row.name, row.first_seen_at, row.retired_at ?? ""],
    })),
    ...backup.data_keys.map((row) => ({
      sql: `insert or ignore into data_keys
            (environment_id, version, wrapping_key_id, iv, wrapped, state, created_at)
          select ?, ?, ?, unhex(?), unhex(?),
            case when exists (select 1 from data_keys where environment_id = ? and state = 'active')
              then 'decrypt_only' else ? end, ?
          where ${liveAsBackedUp}`,
      params: [
        row.environment_id,
        String(row.version),
        row.wrapping_key_id,
        row.iv,
        row.wrapped,
        row.environment_id,
        row.state,
        row.created_at,
        ...pair(row.environment_id),
      ],
    })),
    ...backup.secrets.flatMap((row) => {
      const key = wrapOf.get(`${row.environment_id}\0${row.data_key_version}`)
      if (!key) return []
      return [
        {
          sql: `insert or replace into secrets
                (environment_id, name, version, data_key_version, iv, ciphertext,
                 owner, expires_at, notes, updated_at, updated_by)
              select ?, ?, ?, ?, unhex(?), unhex(?), nullif(?, ''), nullif(?, ''), nullif(?, ''), ?, ?
              where ${liveAsBackedUp}
                and exists (select 1 from data_keys where environment_id = ? and version = ?
                  and wrapping_key_id = ? and iv = unhex(?) and wrapped = unhex(?))`,
          params: [
            row.environment_id,
            row.name,
            String(row.version),
            String(row.data_key_version),
            row.iv,
            row.ciphertext,
            row.owner ?? "",
            row.expires_at ?? "",
            row.notes ?? "",
            row.updated_at,
            row.updated_by,
            ...pair(row.environment_id),
            row.environment_id,
            String(key.version),
            key.wrapping_key_id,
            key.iv,
            key.wrapped,
          ],
        },
      ]
    }),
    ...backup.federations.map((row) => ({
      sql: `insert or replace into federations
            (environment_id, name, provider, issuer, subject, reference, owner, verified_at, updated_at, updated_by)
          select ?, ?, ?, ?, ?, ?, nullif(?, ''), nullif(?, ''), ?, ?
          where ${liveAsBackedUp}`,
      params: [
        row.environment_id,
        row.name,
        row.provider,
        row.issuer,
        row.subject,
        row.reference,
        row.owner ?? "",
        row.verified_at ?? "",
        row.updated_at,
        row.updated_by,
        ...pair(row.environment_id),
      ],
    })),
    {
      sql: `insert into audit (at, actor, action, bundle, names, outcome) values (?, 'restore', 'restore', '*', ?, ?)`,
      params: [
        restoredAt,
        JSON.stringify([
          ...backup.secrets.map((row) => `${row.environment_id}/${row.name}`),
          ...backup.federations.map((row) => `federation:${row.environment_id}/${row.name}`),
        ]),
        `ok:${source}`,
      ],
    },
  ]
}

export const decodeBackup = Schema.decodeUnknownEffect(Schema.fromJsonString(Backup))
