import { Clock, Context, Effect, Schema } from "effect"
import { MasterKeys } from "./crypto"
import { listLedger } from "./ledger"
import { listFederations, loadAllSecrets } from "./store"

// The daily backup: every secrets row as stored, still encrypted, and every
// federation, written to R2 as backups/YYYY-MM-DD.json. Restoring one needs
// the master keys whose ids its rows carry.

export class Backups extends Context.Service<Backups, R2Bucket>()("portona/Backups") {}

export const BACKUP_RETENTION_DAYS = 90
const PREFIX = "backups/"

const Hex = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{2})+$/))

export const Backup = Schema.Struct({
  format: Schema.Literal("portona-backup/1"),
  created_at: Schema.String,
  // The master key that was current when the backup was taken.
  key_id: Schema.String,
  secrets: Schema.Array(
    Schema.Struct({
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
    }),
  ),
  // From 0.4.
  federations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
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
      }),
    ),
  ),
  // From 0.5: the environment ledger.
  environments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        first_seen_at: Schema.String,
        retired_at: Schema.NullOr(Schema.String),
      }),
    ),
  ),
})
export type Backup = typeof Backup.Type

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")

export const backupSecrets = Effect.fnUntraced(function* () {
  const bucket = yield* Backups
  const { current } = yield* MasterKeys
  const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString()
  const rows = yield* loadAllSecrets()
  const backup: Backup = {
    format: "portona-backup/1",
    created_at: createdAt,
    key_id: current.id,
    secrets: rows.map((row) => ({ ...row, iv: hex(row.iv), ciphertext: hex(row.ciphertext) })),
    federations: yield* listFederations(),
    environments: yield* listLedger(),
  }
  const key = `${PREFIX}${createdAt.slice(0, 10)}.json`
  yield* Effect.promise(() =>
    bucket.put(key, JSON.stringify(backup), {
      httpMetadata: { contentType: "application/json" },
    }),
  )
  return { key, secrets: rows.length }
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
    const page = yield* Effect.promise(() => bucket.list({ prefix: PREFIX, cursor }))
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
const notRetiredSince = "not exists (select 1 from environments where name = ? and retired_at > ?)"

export const restoreBatch = (backup: Backup, restoredAt: string, source: string) => [
  ...(backup.environments ?? []).map((row) => ({
    sql: `insert or ignore into environments (id, name, first_seen_at, retired_at)
          values (?, ?, ?, nullif(?, ''))`,
    params: [row.id, row.name, row.first_seen_at, row.retired_at ?? ""],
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

export const decodeBackup = Schema.decodeUnknownEffect(Schema.fromJsonString(Backup))
