import { Clock, Context, Effect, Schema } from "effect"
import { decrypt, encrypt, MasterKeys, type Encrypted, type SecretRef } from "./crypto"
import { Refused } from "./refusal"

export class Db extends Context.Service<Db, D1Database>()("portona/Db") {}

export type AuditEntry = {
  readonly actor: string
  readonly action:
    "exchange" | "set" | "delete" | "reencrypt" | "details" | "federation_set" | "federation_delete"
  // The environment's name.
  readonly bundle: string
  readonly names: ReadonlyArray<string>
  readonly outcome: string
  readonly thread_id?: string | undefined
  readonly jti?: string | undefined
  // Exchanges only. The environment's configured ID, if it has one.
  readonly environment_id?: string | undefined
  readonly issuer?: string | undefined
  // The grants that allowed a granted exchange.
  readonly grant_ids?: ReadonlyArray<string> | undefined
}

export type SecretRow = SecretRef & Encrypted

const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString())

// With onlyIfChanged, the row is written only if the statement before it in
// the same batch changed a row.
const auditStatement = (
  db: D1Database,
  at: string,
  entry: AuditEntry,
  { onlyIfChanged = false } = {},
) =>
  db
    .prepare(
      `insert into audit (at, actor, thread_id, action, bundle, names, outcome, jti, environment_id, issuer, grant_ids)
       select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${onlyIfChanged ? " where changes() > 0" : ""}`,
    )
    .bind(
      at,
      entry.actor,
      entry.thread_id ?? null,
      entry.action,
      entry.bundle,
      JSON.stringify(entry.names),
      entry.outcome,
      entry.jti ?? null,
      entry.environment_id ?? null,
      entry.issuer ?? null,
      entry.grant_ids ? JSON.stringify(entry.grant_ids) : null,
    )

export const writeAudit = Effect.fnUntraced(function* (entry: AuditEntry) {
  const db = yield* Db
  const at = yield* now
  yield* Effect.promise(() => auditStatement(db, at, entry).run())
})

// Records a token's jti until it expires. The primary key makes a second use
// fail atomically, even when two requests race. Any other database error is a
// defect, not a refusal.
export const claimJti = Effect.fnUntraced(function* (jti: string, expiresAt: number) {
  const db = yield* Db
  yield* Effect.tryPromise({
    try: () =>
      db.prepare("insert into used_jti (jti, expires_at) values (?, ?)").bind(jti, expiresAt).run(),
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) =>
      String(error).includes("UNIQUE constraint failed")
        ? Effect.fail(new Refused({ reason: "replayed_jti" }))
        : Effect.die(error),
    ),
  )
})

// Forgets jtis whose tokens can no longer be accepted. Run by the daily cron.
export const deleteExpiredJtis = Effect.fnUntraced(function* () {
  const db = yield* Db
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
  yield* Effect.promise(() =>
    db.prepare("delete from used_jti where expires_at < ?").bind(now).run(),
  )
})

// Audit rows are kept this long, which bounds what a flood of refused
// requests can store.
export const AUDIT_RETENTION_DAYS = 90

export const deleteOldAudit = Effect.fnUntraced(function* () {
  const db = yield* Db
  const cutoff = new Date((yield* Clock.currentTimeMillis) - AUDIT_RETENTION_DAYS * 86_400_000)
  yield* Effect.promise(() =>
    db.prepare("delete from audit where at < ?").bind(cutoff.toISOString()).run(),
  )
})

type BlobColumn = ArrayBuffer | number[]
type StoredRow = Omit<SecretRow, "iv" | "ciphertext"> & { iv: BlobColumn; ciphertext: BlobColumn }
const toSecretRow = <R extends StoredRow>(row: R) => ({
  ...row,
  iv: new Uint8Array(row.iv),
  ciphertext: new Uint8Array(row.ciphertext),
})

// An environment's rows, still encrypted: those named, or all of them. At
// most 64 names, within D1's limit on bound parameters.
export const loadBundle = Effect.fnUntraced(function* (
  bundle: string,
  names?: ReadonlyArray<string>,
) {
  const db = yield* Db
  const only = names ? ` and name in (${names.map(() => "?").join(", ")})` : ""
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select bundle, name, version, key_id, iv, ciphertext from secrets where bundle = ?${only} order by name`,
      )
      .bind(bundle, ...(names ?? []))
      .all<StoredRow>(),
  )
  return results.map((row): SecretRow => toSecretRow(row))
})

// Every stored row, still encrypted, for backups.
export const loadAllSecrets = Effect.fnUntraced(function* () {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select bundle, name, version, key_id, iv, ciphertext, updated_at, updated_by,
                owner, expires_at, notes
         from secrets order by bundle, name`,
      )
      .all<StoredRow & { updated_at: string; updated_by: string } & SecretDetails>(),
  )
  return results.map(toSecretRow)
})

// Inventory about a secret, never its value: who owns it, the date it
// should be rotated by, and notes such as where it is issued.
export type SecretDetails = {
  readonly owner: string | null
  readonly expires_at: string | null
  readonly notes: string | null
}

export type SecretInfo = {
  readonly bundle: string
  readonly name: string
  readonly version: number
  readonly key_id: string
  readonly updated_at: string
  readonly updated_by: string
} & SecretDetails

// What the admin pages show about stored secrets: never their values.
export const listSecrets = Effect.fnUntraced(function* () {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select bundle, name, version, key_id, updated_at, updated_by, owner, expires_at, notes
         from secrets order by bundle, name`,
      )
      .all<SecretInfo>(),
  )
  return results
})

export type AuditRow = {
  readonly id: number
  readonly at: string
  readonly actor: string
  readonly thread_id: string | null
  readonly action: string
  readonly bundle: string
  readonly names: ReadonlyArray<string>
  readonly outcome: string
  readonly environment_id: string | null
  readonly issuer: string | null
  readonly grant_ids: ReadonlyArray<string> | null
}

// Newest first, a page at a time: rows with an id below `before`.
export const listAudit = Effect.fnUntraced(function* (before: number | undefined, limit: number) {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select id, at, actor, thread_id, action, bundle, names, outcome, environment_id, issuer, grant_ids
         from audit where id < ? order by id desc limit ?`,
      )
      .bind(before ?? Number.MAX_SAFE_INTEGER, limit)
      .all<Omit<AuditRow, "names" | "grant_ids"> & { names: string; grant_ids: string | null }>(),
  )
  return results.map((row): AuditRow => ({
    ...row,
    names: JSON.parse(row.names) as Array<string>,
    grant_ids: row.grant_ids === null ? null : (JSON.parse(row.grant_ids) as Array<string>),
  }))
})

export class WriteConflict extends Schema.TaggedError<WriteConflict>()("WriteConflict", {
  bundle: Schema.String,
  name: Schema.String,
}) {}

// Encrypts and stores a value as the next version of its secret. The write
// only applies if the version is still the one read, and its audit row is
// written in the same transaction only if it applied; a lost race retries
// with the new version.
export const setSecret = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly name: string
  readonly value: string
  readonly actor: string
}) {
  const db = yield* Db
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = yield* Effect.promise(() =>
      db
        .prepare("select version from secrets where bundle = ? and name = ?")
        .bind(input.bundle, input.name)
        .first<{ version: number }>(),
    )
    const version = (current?.version ?? 0) + 1
    const encrypted = yield* encrypt(
      { bundle: input.bundle, name: input.name, version },
      input.value,
    )
    const at = yield* now
    const [write] = yield* Effect.promise(() =>
      db.batch([
        db
          .prepare(
            `insert into secrets (bundle, name, version, key_id, iv, ciphertext, updated_at, updated_by)
             values (?, ?, ?, ?, ?, ?, ?, ?)
             on conflict (bundle, name) do update set
               version = excluded.version, key_id = excluded.key_id, iv = excluded.iv,
               ciphertext = excluded.ciphertext, updated_at = excluded.updated_at,
               updated_by = excluded.updated_by
             where secrets.version = ?`,
          )
          .bind(
            input.bundle,
            input.name,
            version,
            encrypted.key_id,
            encrypted.iv,
            encrypted.ciphertext,
            at,
            input.actor,
            current?.version ?? null,
          ),
        auditStatement(
          db,
          at,
          {
            actor: input.actor,
            action: "set",
            bundle: input.bundle,
            names: [input.name],
            outcome: "ok",
          },
          { onlyIfChanged: true },
        ),
      ]),
    )
    if (write.meta.changes === 1) return { version }
  }
  return yield* new WriteConflict({ bundle: input.bundle, name: input.name })
})

// Returns whether there was a secret to delete; only a deletion is audited.
export const deleteSecret = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly name: string
  readonly actor: string
}) {
  const db = yield* Db
  const at = yield* now
  const [result] = yield* Effect.promise(() =>
    db.batch([
      db
        .prepare("delete from secrets where bundle = ? and name = ?")
        .bind(input.bundle, input.name),
      auditStatement(
        db,
        at,
        {
          actor: input.actor,
          action: "delete",
          bundle: input.bundle,
          names: [input.name],
          outcome: "ok",
        },
        { onlyIfChanged: true },
      ),
    ]),
  )
  return { deleted: result.meta.changes === 1 }
})

// Sets a secret's inventory details, replacing all three. Returns whether
// the secret exists; only a change to an existing secret is audited.
export const setDetails = Effect.fnUntraced(function* (
  input: { readonly bundle: string; readonly name: string; readonly actor: string } & SecretDetails,
) {
  const db = yield* Db
  const at = yield* now
  const [result] = yield* Effect.promise(() =>
    db.batch([
      db
        .prepare(
          "update secrets set owner = ?, expires_at = ?, notes = ? where bundle = ? and name = ?",
        )
        .bind(input.owner, input.expires_at, input.notes, input.bundle, input.name),
      auditStatement(
        db,
        at,
        {
          actor: input.actor,
          action: "details",
          bundle: input.bundle,
          names: [input.name],
          outcome: "ok",
        },
        { onlyIfChanged: true },
      ),
    ]),
  )
  return { updated: result.meta.changes === 1 }
})

export type Federation = {
  readonly bundle: string
  readonly name: string
  readonly provider: string
  readonly issuer: string
  readonly subject: string
  readonly reference: string
  readonly owner: string | null
  readonly verified_at: string | null
  readonly updated_at: string
  readonly updated_by: string
}

export const listFederations = Effect.fnUntraced(function* () {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select bundle, name, provider, issuer, subject, reference, owner, verified_at, updated_at, updated_by
         from federations order by bundle, name`,
      )
      .all<Federation>(),
  )
  return results
})

// Records a federation, replacing one of the same name. `verified` stamps
// it as checked against the provider now; saving without it clears the
// stamp, since the record may no longer match the provider.
export const setFederation = Effect.fnUntraced(function* (
  input: Omit<Federation, "verified_at" | "updated_at" | "updated_by"> & {
    readonly verified: boolean
    readonly actor: string
  },
) {
  const db = yield* Db
  const at = yield* now
  yield* Effect.promise(() =>
    db.batch([
      db
        .prepare(
          `insert or replace into federations
             (bundle, name, provider, issuer, subject, reference, owner, verified_at, updated_at, updated_by)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          input.bundle,
          input.name,
          input.provider,
          input.issuer,
          input.subject,
          input.reference,
          input.owner,
          input.verified ? at : null,
          at,
          input.actor,
        ),
      auditStatement(db, at, {
        actor: input.actor,
        action: "federation_set",
        bundle: input.bundle,
        names: [input.name],
        outcome: "ok",
      }),
    ]),
  )
})

export const deleteFederation = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly name: string
  readonly actor: string
}) {
  const db = yield* Db
  const at = yield* now
  const [result] = yield* Effect.promise(() =>
    db.batch([
      db
        .prepare("delete from federations where bundle = ? and name = ?")
        .bind(input.bundle, input.name),
      auditStatement(
        db,
        at,
        {
          actor: input.actor,
          action: "federation_delete",
          bundle: input.bundle,
          names: [input.name],
          outcome: "ok",
        },
        { onlyIfChanged: true },
      ),
    ]),
  )
  return { deleted: result.meta.changes === 1 }
})

// Re-encrypts every row that is not under the current master key, keeping
// its version, so the previous key can be retired. Each row is replaced only
// if it still holds exactly what was read: the IV is fresh on every write, so
// it tells a row apart from one deleted and recreated with the same version
// and key. A row changed in the meantime is left alone. `remaining` counts
// rows still on another key afterwards, such as one a Worker on the old key
// wrote during the pass; run it again once old Workers have drained.
export const reencryptSecrets = Effect.fnUntraced(function* (actor: string) {
  const db = yield* Db
  const { current } = yield* MasterKeys
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        "select bundle, name, version, key_id, iv, ciphertext from secrets where key_id != ?",
      )
      .bind(current.id)
      .all<StoredRow>(),
  )
  let reencrypted = 0
  for (const row of results.map(toSecretRow)) {
    const encrypted = yield* encrypt(row, yield* decrypt(row, row))
    const at = yield* now
    const [write] = yield* Effect.promise(() =>
      db.batch([
        db
          .prepare(
            `update secrets set key_id = ?, iv = ?, ciphertext = ?
             where bundle = ? and name = ? and version = ? and key_id = ? and iv = ?`,
          )
          .bind(
            encrypted.key_id,
            encrypted.iv,
            encrypted.ciphertext,
            row.bundle,
            row.name,
            row.version,
            row.key_id,
            row.iv,
          ),
        auditStatement(
          db,
          at,
          { actor, action: "reencrypt", bundle: row.bundle, names: [row.name], outcome: "ok" },
          { onlyIfChanged: true },
        ),
      ]),
    )
    reencrypted += write.meta.changes
  }
  const left = yield* Effect.promise(() =>
    db
      .prepare("select count(*) as n from secrets where key_id != ?")
      .bind(current.id)
      .first<{ n: number }>(),
  )
  return { reencrypted, remaining: left?.n ?? 0 }
})
