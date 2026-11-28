import { Clock, Context, Effect } from "effect"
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

const auditStatement = (db: D1Database, at: string, entry: AuditEntry) =>
  db
    .prepare(
      `insert into audit (at, actor, thread_id, action, bundle, names, outcome, jti)
       values (?, ?, ?, ?, ?, ?, ?, ?)`,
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

// Encrypts and stores a value as the next version of its secret. The write
// and its audit row commit together.
export const setSecret = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly name: string
  readonly value: string
  readonly actor: string
}) {
  const db = yield* Db
  const current = yield* Effect.promise(() =>
    db
      .prepare("select version from secrets where bundle = ? and name = ?")
      .bind(input.bundle, input.name)
      .first<{ version: number }>(),
  )
  const version = (current?.version ?? 0) + 1
  const encrypted = yield* encrypt({ bundle: input.bundle, name: input.name, version }, input.value)
  const at = yield* now
  yield* Effect.promise(() =>
    db.batch([
      db
        .prepare(
          `insert into secrets (bundle, name, version, key_id, iv, ciphertext, updated_at, updated_by)
             values (?, ?, ?, ?, ?, ?, ?, ?)
             on conflict (bundle, name) do update set
               version = excluded.version, key_id = excluded.key_id, iv = excluded.iv,
               ciphertext = excluded.ciphertext, updated_at = excluded.updated_at,
               updated_by = excluded.updated_by`,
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
        ),
      auditStatement(db, at, {
        actor: input.actor,
        action: "set",
        bundle: input.bundle,
        names: [input.name],
        outcome: "ok",
      }),
    ]),
  )
  return { version }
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
