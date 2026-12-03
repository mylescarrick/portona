import { Clock, Context, Effect, Schema } from "effect"
import { MasterKeys } from "./crypto"
import { Db } from "./store"

// The daily backup: one snapshot of everything a restore needs, still
// encrypted, written to R2 as backups/YYYY-MM-DD.json. Format 2 (0.6.4) holds
// the environment ledger, every secrets row, each environment's wrapped data
// keys and its data-keyed copies (secrets_v2), and every federation. Restoring
// it needs the master keys whose ids its rows carry and, for the data-keyed
// copies, the wrapping keys its data keys name. Format 1, written up to
// 0.6.3, still restores.

export class Backups extends Context.Service<Backups, R2Bucket>()("portona/Backups") {}

export const BACKUP_RETENTION_DAYS = 90
const PREFIX = "backups/"

const Hex = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{2})+$/))

const SecretEntry = Schema.Struct({
  bundle: Schema.String,
  name: Schema.String,
  version: Schema.Int,
  key_id: Schema.String,
  iv: Hex,
  ciphertext: Hex,
  updated_at: Schema.String,
  updated_by: Schema.String,
  // From 0.4. Absent in older backups, which restore with no details.
  owner: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expires_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  notes: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const FederationEntry = Schema.Struct({
  bundle: Schema.String,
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

const EnvironmentEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  first_seen_at: Schema.String,
  retired_at: Schema.NullOr(Schema.String),
  // From format 2.
  data_key_reads_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const DataKeyEntry = Schema.Struct({
  environment_id: Schema.String,
  version: Schema.Int,
  wrapping_key_id: Schema.String,
  iv: Hex,
  wrapped: Hex,
  state: Schema.Literals(["active", "decrypt_only", "retired"]),
  created_at: Schema.String,
})

const DataKeyedEntry = Schema.Struct({
  environment_id: Schema.String,
  name: Schema.String,
  version: Schema.Int,
  data_key_version: Schema.Int,
  iv: Hex,
  ciphertext: Hex,
  legacy_iv: Hex,
  owner: Schema.NullOr(Schema.String),
  expires_at: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
  updated_by: Schema.String,
})

const BackupV1 = Schema.Struct({
  format: Schema.Literal("portona-backup/1"),
  created_at: Schema.String,
  // The master key that was current when the backup was taken.
  key_id: Schema.String,
  secrets: Schema.Array(SecretEntry),
  // From 0.4.
  federations: Schema.optionalKey(Schema.Array(FederationEntry)),
  // From 0.5: the environment ledger.
  environments: Schema.optionalKey(Schema.Array(EnvironmentEntry)),
})

const BackupV2 = Schema.Struct({
  format: Schema.Literal("portona-backup/2"),
  created_at: Schema.String,
  key_id: Schema.String,
  // The wrapping keys the data keys need, by id: none until one is set.
  wrapping_key_ids: Schema.Array(Schema.String),
  environments: Schema.Array(EnvironmentEntry),
  // The master-key rows: complete until the M3 cutover.
  secrets: Schema.Array(SecretEntry),
  data_keys: Schema.Array(DataKeyEntry),
  secrets_v2: Schema.Array(DataKeyedEntry),
  federations: Schema.Array(FederationEntry),
})

type SecretEntry = typeof SecretEntry.Type
type FederationEntry = typeof FederationEntry.Type
type EnvironmentEntry = typeof EnvironmentEntry.Type
type DataKeyEntry = typeof DataKeyEntry.Type
type DataKeyedEntry = typeof DataKeyedEntry.Type

export const Backup = Schema.Union([BackupV1, BackupV2])
export type Backup = typeof Backup.Type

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
// copy, the data key it needs and the ledger row it reads by are from the
// same moment.
export const backupSecrets = Effect.fnUntraced(function* () {
  const bucket = yield* Backups
  const db = yield* Db
  const { current } = yield* MasterKeys
  const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString()
  const [environments, secrets, dataKeys, copies, federations] = yield* Effect.promise(() =>
    db.batch([
      db.prepare(
        `select id, name, first_seen_at, retired_at, data_key_reads_at
         from environments order by name, id`,
      ),
      db.prepare(
        `select bundle, name, version, key_id, iv, ciphertext, updated_at, updated_by,
                owner, expires_at, notes
         from secrets order by bundle, name`,
      ),
      db.prepare(
        `select environment_id, version, wrapping_key_id, iv, wrapped, state, created_at
         from data_keys order by environment_id, version`,
      ),
      db.prepare(
        `select environment_id, name, version, data_key_version, iv, ciphertext, legacy_iv,
                owner, expires_at, notes, updated_at, updated_by
         from secrets_v2 order by environment_id, name`,
      ),
      db.prepare(
        `select bundle, name, provider, issuer, subject, reference, owner, verified_at,
                updated_at, updated_by
         from federations order by bundle, name`,
      ),
    ]),
  )
  type Rows<T> = { results: Array<T> }
  const data_keys = (dataKeys as Rows<Stored<DataKeyEntry, "iv" | "wrapped">>).results.map((row) =>
    fromBlobs(row, ["iv", "wrapped"]),
  )
  const backup: Backup = {
    format: "portona-backup/2",
    created_at: createdAt,
    key_id: current.id,
    wrapping_key_ids: [...new Set(data_keys.map((k) => k.wrapping_key_id))].sort(),
    environments: (environments as Rows<EnvironmentEntry>).results,
    secrets: (secrets as Rows<Stored<SecretEntry, "iv" | "ciphertext">>).results.map((row) =>
      fromBlobs(row, ["iv", "ciphertext"]),
    ),
    data_keys,
    secrets_v2: (
      copies as Rows<Stored<DataKeyedEntry, "iv" | "ciphertext" | "legacy_iv">>
    ).results.map((row) => fromBlobs(row, ["iv", "ciphertext", "legacy_iv"])),
    federations: (federations as Rows<FederationEntry>).results,
  }
  const key = `${PREFIX}${createdAt.slice(0, 10)}.json`
  yield* Effect.promise(() =>
    bucket.put(key, JSON.stringify(backup), {
      httpMetadata: { contentType: "application/json" },
    }),
  )
  return { key, secrets: backup.secrets.length, dataKeyed: backup.secrets_v2.length }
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
// runs as one transaction: each backed-up secret and federation replaces any
// row of the same bundle and name, other rows are left alone, and an audit
// row records the restore. Parameters are strings only, as `cf d1 query`
// takes them, so a missing detail is sent as "" and stored as null; no
// detail can be empty.
//
// The ledger restores first, and only fills gaps: a row whose ID or live name
// the database already has is skipped, so the current ledger wins. A secret
// or federation last written before its name was retired is skipped, so a
// restore never hands a retired name's secrets to the environment that took
// the name over.
//
// Format 2 also restores data keys and data-keyed copies, never for an
// environment ID the ledger has retired: IDs are never reused, so a retired
// ID's keys and copies can only belong to secrets that were let go. A data
// key fills a gap only, so one the database already holds stays as it is,
// and a copy is restored only if the database then holds the very data key
// it was encrypted with (same version, wrapping key and wrap); otherwise its
// master-key row is restored alone and the next backfill copies it.
const notRetiredSince = "not exists (select 1 from environments where name = ? and retired_at > ?)"
const idNotRetired =
  "not exists (select 1 from environments where id = ? and retired_at is not null)"

export const restoreBatch = (backup: Backup, restoredAt: string, source: string) => {
  const dataKeys = backup.format === "portona-backup/2" ? backup.data_keys : []
  const copies = backup.format === "portona-backup/2" ? backup.secrets_v2 : []
  const wrapOf = new Map(dataKeys.map((k) => [`${k.environment_id}\0${k.version}`, k]))
  return [
    ...(backup.environments ?? []).map((row) => ({
      sql: `insert or ignore into environments (id, name, first_seen_at, retired_at, data_key_reads_at)
          values (?, ?, ?, nullif(?, ''), nullif(?, ''))`,
      params: [
        row.id,
        row.name,
        row.first_seen_at,
        row.retired_at ?? "",
        row.data_key_reads_at ?? "",
      ],
    })),
    ...dataKeys.map((row) => ({
      sql: `insert or ignore into data_keys
            (environment_id, version, wrapping_key_id, iv, wrapped, state, created_at)
          select ?, ?, ?, unhex(?), unhex(?), ?, ?
          where ${idNotRetired}`,
      params: [
        row.environment_id,
        String(row.version),
        row.wrapping_key_id,
        row.iv,
        row.wrapped,
        row.state,
        row.created_at,
        row.environment_id,
      ],
    })),
    ...backup.secrets.map((row) => ({
      sql: `insert or replace into secrets
            (bundle, name, version, key_id, iv, ciphertext, updated_at, updated_by, owner, expires_at, notes)
          select ?, ?, ?, ?, unhex(?), unhex(?), ?, ?, nullif(?, ''), nullif(?, ''), nullif(?, '')
          where ${notRetiredSince}`,
      params: [
        row.bundle,
        row.name,
        String(row.version),
        row.key_id,
        row.iv,
        row.ciphertext,
        row.updated_at,
        row.updated_by,
        row.owner ?? "",
        row.expires_at ?? "",
        row.notes ?? "",
        row.bundle,
        row.updated_at,
      ],
    })),
    ...copies.flatMap((row) => {
      const key = wrapOf.get(`${row.environment_id}\0${row.data_key_version}`)
      if (!key) return []
      return [
        {
          sql: `insert or replace into secrets_v2
                (environment_id, name, version, data_key_version, iv, ciphertext, legacy_iv,
                 owner, expires_at, notes, updated_at, updated_by)
              select ?, ?, ?, ?, unhex(?), unhex(?), unhex(?),
                nullif(?, ''), nullif(?, ''), nullif(?, ''), ?, ?
              where ${idNotRetired}
                and exists (select 1 from data_keys where environment_id = ? and version = ?
                  and wrapping_key_id = ? and iv = unhex(?) and wrapped = unhex(?))`,
          params: [
            row.environment_id,
            row.name,
            String(row.version),
            String(row.data_key_version),
            row.iv,
            row.ciphertext,
            row.legacy_iv,
            row.owner ?? "",
            row.expires_at ?? "",
            row.notes ?? "",
            row.updated_at,
            row.updated_by,
            row.environment_id,
            row.environment_id,
            String(key.version),
            key.wrapping_key_id,
            key.iv,
            key.wrapped,
          ],
        },
      ]
    }),
    ...(backup.federations ?? []).map((row) => ({
      sql: `insert or replace into federations
            (bundle, name, provider, issuer, subject, reference, owner, verified_at, updated_at, updated_by)
          select ?, ?, ?, ?, ?, ?, nullif(?, ''), nullif(?, ''), ?, ?
          where ${notRetiredSince}`,
      params: [
        row.bundle,
        row.name,
        row.provider,
        row.issuer,
        row.subject,
        row.reference,
        row.owner ?? "",
        row.verified_at ?? "",
        row.updated_at,
        row.updated_by,
        row.bundle,
        row.updated_at,
      ],
    })),
    {
      sql: `insert into audit (at, actor, action, bundle, names, outcome) values (?, 'restore', 'restore', '*', ?, ?)`,
      params: [
        restoredAt,
        JSON.stringify([
          ...backup.secrets.map((row) => `${row.bundle}/${row.name}`),
          ...(backup.federations ?? []).map((row) => `federation:${row.bundle}/${row.name}`),
        ]),
        `ok:${source}`,
      ],
    },
  ]
}

export const decodeBackup = Schema.decodeUnknownEffect(Schema.fromJsonString(Backup))
