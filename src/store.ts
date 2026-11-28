import { Clock, Context, Effect, Schema } from "effect"
import { encrypt, type Encrypted, type SecretRef } from "./crypto"
import { Refused } from "./refusal"

export class Db extends Context.Service<Db, D1Database>()("portona/Db") {}

export type AuditEntry = {
  readonly actor: string
  readonly action: "exchange" | "set" | "delete"
  readonly bundle: string
  readonly names: ReadonlyArray<string>
  readonly outcome: string
  readonly thread_id?: string | undefined
  readonly jti?: string | undefined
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
      `insert into audit (at, actor, thread_id, action, bundle, names, outcome, jti)
       select ?, ?, ?, ?, ?, ?, ?, ?${onlyIfChanged ? " where changes() > 0" : ""}`,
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

export const loadBundle = Effect.fnUntraced(function* (bundle: string) {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        "select bundle, name, version, key_id, iv, ciphertext from secrets where bundle = ? order by name",
      )
      .bind(bundle)
      .all<{
        bundle: string
        name: string
        version: number
        key_id: string
        iv: ArrayBuffer | number[]
        ciphertext: ArrayBuffer | number[]
      }>(),
  )
  return results.map((row): SecretRow => ({
    ...row,
    iv: new Uint8Array(row.iv),
    ciphertext: new Uint8Array(row.ciphertext),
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

export const deleteSecret = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly name: string
  readonly actor: string
}) {
  const db = yield* Db
  const at = yield* now
  yield* Effect.promise(() =>
    db.batch([
      db
        .prepare("delete from secrets where bundle = ? and name = ?")
        .bind(input.bundle, input.name),
      auditStatement(db, at, {
        actor: input.actor,
        action: "delete",
        bundle: input.bundle,
        names: [input.name],
        outcome: "ok",
      }),
    ]),
  )
})
