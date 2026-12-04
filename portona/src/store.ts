import { Clock, Context, Effect, Schema } from "effect"
import {
  decrypt,
  encrypt,
  rewrapDataKey,
  unwrapDataKey,
  wrapNewDataKey,
  Wrapping,
  type Encrypted,
  type WrappedKey,
} from "./crypto"
import { Refused } from "./refusal"

export class Db extends Context.Service<Db, D1Database>()("portona/Db") {}

export type AuditEntry = {
  readonly actor: string
  readonly action:
    | "exchange"
    | "set"
    | "delete"
    | "details"
    | "federation_set"
    | "federation_delete"
    | "rotate_data_key"
    | "rewrap"
  // The environment's name.
  readonly bundle: string
  readonly names: ReadonlyArray<string>
  readonly outcome: string
  readonly thread_id?: string | undefined
  readonly jti?: string | undefined
  readonly environment_id?: string | undefined
  readonly issuer?: string | undefined
  // The grants that allowed a granted exchange.
  readonly grant_ids?: ReadonlyArray<string> | undefined
}

export const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString())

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
const bytes = (blob: BlobColumn) => new Uint8Array(blob)

// A stored secret, still encrypted, with the wrapped data key that opens it.
export type SecretRow = {
  readonly environment_id: string
  readonly name: string
  readonly version: number
  readonly data_key_version: number
  readonly key: WrappedKey
} & Encrypted

type StoredRow = {
  environment_id: string
  name: string
  version: number
  data_key_version: number
  iv: BlobColumn
  ciphertext: BlobColumn
  wrapping_key_id: string
  key_iv: BlobColumn
  wrapped: BlobColumn
}
const toSecretRow = (row: StoredRow): SecretRow => ({
  environment_id: row.environment_id,
  name: row.name,
  version: row.version,
  data_key_version: row.data_key_version,
  iv: bytes(row.iv),
  ciphertext: bytes(row.ciphertext),
  key: { wrapping_key_id: row.wrapping_key_id, iv: bytes(row.key_iv), wrapped: bytes(row.wrapped) },
})

const SECRET_COLUMNS = `s.environment_id, s.name, s.version, s.data_key_version, s.iv, s.ciphertext,
  k.wrapping_key_id, k.iv as key_iv, k.wrapped`

// An environment's secrets, still encrypted: those named, or all of them, and
// only while the ledger holds its ID live under this name. At most 64 names,
// within D1's limit on bound parameters.
export const loadSecrets = Effect.fnUntraced(function* (
  environmentId: string,
  bundle: string,
  names?: ReadonlyArray<string>,
) {
  const db = yield* Db
  const only = names ? ` and s.name in (${names.map(() => "?").join(", ")})` : ""
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select ${SECRET_COLUMNS} from secrets s
         join environments e on e.id = s.environment_id and e.name = ? and e.retired_at is null
         join data_keys k on k.environment_id = s.environment_id and k.version = s.data_key_version
         where s.environment_id = ?${only} order by s.name`,
      )
      .bind(bundle, environmentId, ...(names ?? []))
      .all<StoredRow>(),
  )
  return results.map(toSecretRow)
})

// Decrypts rows, unwrapping each data key once.
export const decryptor = () => {
  const keys = new Map<string, CryptoKey>()
  return (row: SecretRow) =>
    Effect.gen(function* () {
      const cacheKey = `${row.environment_id}\0${row.data_key_version}`
      let key = keys.get(cacheKey)
      if (!key) {
        key = yield* unwrapDataKey(row.environment_id, row.data_key_version, row.key)
        keys.set(cacheKey, key)
      }
      return yield* decrypt(key, row, row)
    })
}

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
  readonly data_key_version: number
  readonly wrapping_key_id: string
  readonly updated_at: string
  readonly updated_by: string
} & SecretDetails

// What the admin pages show about stored secrets of live environments: never
// their values.
export const listSecrets = Effect.fnUntraced(function* () {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select e.name as bundle, s.name, s.version, s.data_key_version, k.wrapping_key_id,
                s.updated_at, s.updated_by, s.owner, s.expires_at, s.notes
         from secrets s
         join environments e on e.id = s.environment_id and e.retired_at is null
         join data_keys k on k.environment_id = s.environment_id and k.version = s.data_key_version
         order by e.name, s.name`,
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

const LIVE = "exists (select 1 from environments where id = ? and name = ? and retired_at is null)"
// The data key a write encrypted under is still the environment's active one,
// so a rotation that moved on meanwhile can't strand the write.
const STILL_ACTIVE =
  "exists (select 1 from data_keys where environment_id = ? and version = ? and state = 'active')"

// The environment's active data key, unwrapped, creating its first one if it
// has none. The environment must be live in the ledger under this name, so a
// data key is never created for an ID the ledger hasn't pinned to the name.
export const activeDataKey = Effect.fnUntraced(function* (environmentId: string, bundle: string) {
  const db = yield* Db
  const select = () =>
    db
      .prepare(
        `select k.version, k.wrapping_key_id, k.iv, k.wrapped from data_keys k
         join environments e on e.id = k.environment_id and e.name = ? and e.retired_at is null
         where k.environment_id = ? and k.state = 'active'`,
      )
      .bind(bundle, environmentId)
      .first<{ version: number; wrapping_key_id: string; iv: BlobColumn; wrapped: BlobColumn }>()
  let row = yield* Effect.promise(select)
  if (!row) {
    const wrapped = yield* wrapNewDataKey(environmentId, 1)
    const createdAt = yield* now
    // Ignored if another write created it first; the select then finds theirs.
    yield* Effect.promise(() =>
      db
        .prepare(
          `insert or ignore into data_keys
             (environment_id, version, wrapping_key_id, iv, wrapped, state, created_at)
           select ?, 1, ?, ?, ?, 'active', ?
           where ${LIVE} and not exists (select 1 from data_keys where environment_id = ?)`,
        )
        .bind(
          environmentId,
          wrapped.wrapping_key_id,
          wrapped.iv,
          wrapped.wrapped,
          createdAt,
          environmentId,
          bundle,
          environmentId,
        )
        .run(),
    )
    row = yield* Effect.promise(select)
  }
  if (!row) {
    return yield* Effect.die(new Error(`${bundle} (${environmentId}) is not live in the ledger`))
  }
  const key = yield* unwrapDataKey(environmentId, row.version, {
    wrapping_key_id: row.wrapping_key_id,
    iv: bytes(row.iv),
    wrapped: bytes(row.wrapped),
  }).pipe(Effect.orDie)
  return { version: row.version, key }
})

export class WriteConflict extends Schema.TaggedError<WriteConflict>()("WriteConflict", {
  bundle: Schema.String,
  name: Schema.String,
}) {}

// Encrypts and stores a value as the next version of its secret, under the
// environment's active data key. The write applies only if the version is
// still the one read, the environment is still live under this name and the
// data key is still active, and its audit row is written in the same
// transaction only if it applied; a lost race (a newer version, or a rotation
// that made a new data key) retries with the current version and data key.
export const setSecret = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly environment_id: string
  readonly name: string
  readonly value: string
  readonly actor: string
}) {
  const db = yield* Db
  for (let attempt = 0; attempt < 5; attempt++) {
    const dataKey = yield* activeDataKey(input.environment_id, input.bundle)
    const current = yield* Effect.promise(() =>
      db
        .prepare("select version from secrets where environment_id = ? and name = ?")
        .bind(input.environment_id, input.name)
        .first<{ version: number }>(),
    )
    const version = (current?.version ?? 0) + 1
    const encrypted = yield* encrypt(
      dataKey.key,
      { environment_id: input.environment_id, name: input.name, version },
      input.value,
    )
    const at = yield* now
    const [write] = yield* Effect.promise(() =>
      db.batch([
        db
          .prepare(
            `insert into secrets (environment_id, name, version, data_key_version, iv, ciphertext,
               updated_at, updated_by)
             select ?, ?, ?, ?, ?, ?, ?, ? where ${LIVE} and ${STILL_ACTIVE}
             on conflict (environment_id, name) do update set
               version = excluded.version, data_key_version = excluded.data_key_version,
               iv = excluded.iv, ciphertext = excluded.ciphertext,
               updated_at = excluded.updated_at, updated_by = excluded.updated_by
             where secrets.version = ?`,
          )
          .bind(
            input.environment_id,
            input.name,
            version,
            dataKey.version,
            encrypted.iv,
            encrypted.ciphertext,
            at,
            input.actor,
            input.environment_id,
            input.bundle,
            input.environment_id,
            dataKey.version,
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
            environment_id: input.environment_id,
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
  readonly environment_id: string
  readonly name: string
  readonly actor: string
}) {
  const db = yield* Db
  const at = yield* now
  const [result] = yield* Effect.promise(() =>
    db.batch([
      db
        .prepare("delete from secrets where environment_id = ? and name = ?")
        .bind(input.environment_id, input.name),
      auditStatement(
        db,
        at,
        {
          actor: input.actor,
          action: "delete",
          bundle: input.bundle,
          names: [input.name],
          outcome: "ok",
          environment_id: input.environment_id,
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
  input: {
    readonly bundle: string
    readonly environment_id: string
    readonly name: string
    readonly actor: string
  } & SecretDetails,
) {
  const db = yield* Db
  const at = yield* now
  const [result] = yield* Effect.promise(() =>
    db.batch([
      db
        .prepare(
          "update secrets set owner = ?, expires_at = ?, notes = ? where environment_id = ? and name = ?",
        )
        .bind(input.owner, input.expires_at, input.notes, input.environment_id, input.name),
      auditStatement(
        db,
        at,
        {
          actor: input.actor,
          action: "details",
          bundle: input.bundle,
          names: [input.name],
          outcome: "ok",
          environment_id: input.environment_id,
        },
        { onlyIfChanged: true },
      ),
    ]),
  )
  return { updated: result.meta.changes === 1 }
})

// Data-key rotation: gives the environment a new active data key, re-encrypts
// each of its secrets under it, and deletes older keys once no secret needs
// them. Each secret is replaced only if it still holds exactly what was read
// (version, data key and IV), so a write that lands meanwhile is never
// overwritten with the value read before it; such a secret is already under
// the new key. Resumable: run it again and it finishes what's left.
export const rotateDataKey = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly environment_id: string
  readonly actor: string
}) {
  const db = yield* Db
  const current = yield* activeDataKey(input.environment_id, input.bundle)
  const pending = yield* Effect.promise(() =>
    db
      .prepare("select 1 from secrets where environment_id = ? and data_key_version != ? limit 1")
      .bind(input.environment_id, current.version)
      .first(),
  )
  // A new key, unless a previous run's key still has secrets to move onto it.
  let target = current
  if (!pending) {
    const version = current.version + 1
    const wrapped = yield* wrapNewDataKey(input.environment_id, version)
    const at = yield* now
    yield* Effect.promise(() =>
      db.batch([
        db
          .prepare(
            "update data_keys set state = 'decrypt_only' where environment_id = ? and version = ? and state = 'active'",
          )
          .bind(input.environment_id, current.version),
        db
          .prepare(
            `insert into data_keys (environment_id, version, wrapping_key_id, iv, wrapped, state, created_at)
             select ?, ?, ?, ?, ?, 'active', ? where changes() > 0`,
          )
          .bind(
            input.environment_id,
            version,
            wrapped.wrapping_key_id,
            wrapped.iv,
            wrapped.wrapped,
            at,
          ),
      ]),
    )
    target = yield* activeDataKey(input.environment_id, input.bundle)
  }
  const read = decryptor()
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select ${SECRET_COLUMNS} from secrets s
         join data_keys k on k.environment_id = s.environment_id and k.version = s.data_key_version
         where s.environment_id = ? and s.data_key_version != ?`,
      )
      .bind(input.environment_id, target.version)
      .all<StoredRow>(),
  )
  let rotated = 0
  for (const row of results.map(toSecretRow)) {
    const value = yield* read(row).pipe(Effect.orDie)
    const encrypted = yield* encrypt(target.key, row, value).pipe(Effect.orDie)
    const at = yield* now
    const [write] = yield* Effect.promise(() =>
      db.batch([
        db
          .prepare(
            `update secrets set data_key_version = ?, iv = ?, ciphertext = ?
             where environment_id = ? and name = ? and version = ? and data_key_version = ? and iv = ?
               and ${STILL_ACTIVE}`,
          )
          .bind(
            target.version,
            encrypted.iv,
            encrypted.ciphertext,
            row.environment_id,
            row.name,
            row.version,
            row.data_key_version,
            row.iv,
            row.environment_id,
            target.version,
          ),
        auditStatement(
          db,
          at,
          {
            actor: input.actor,
            action: "rotate_data_key",
            bundle: input.bundle,
            names: [row.name],
            outcome: `ok:v${target.version}`,
            environment_id: input.environment_id,
          },
          { onlyIfChanged: true },
        ),
      ]),
    )
    rotated += write.meta.changes
  }
  // Older keys no secret needs any more.
  yield* Effect.promise(() =>
    db
      .prepare(
        `delete from data_keys where environment_id = ? and state = 'decrypt_only'
         and not exists (select 1 from secrets s where s.environment_id = data_keys.environment_id
           and s.data_key_version = data_keys.version)`,
      )
      .bind(input.environment_id)
      .run(),
  )
  const left = yield* Effect.promise(() =>
    db
      .prepare(
        "select count(*) as n from secrets where environment_id = ? and data_key_version != ?",
      )
      .bind(input.environment_id, target.version)
      .first<{ n: number }>(),
  )
  return { version: target.version, rotated, remaining: left?.n ?? 0 }
})

// Wrapping-key rotation: re-wraps every data key wrapped by the previous
// wrapping key with the current one. Values don't change. Each row is
// replaced only if it still holds the wrap that was read. Once `remaining` is
// 0, PORTONA_WRAPPING_KEY_PREVIOUS can be removed.
export const rewrapDataKeys = Effect.fnUntraced(function* (actor: string) {
  const db = yield* Db
  const { current, previous } = yield* Wrapping
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        "select environment_id, version, wrapping_key_id, iv, wrapped from data_keys where wrapping_key_id != ?",
      )
      .bind(current.id)
      .all<{
        environment_id: string
        version: number
        wrapping_key_id: string
        iv: BlobColumn
        wrapped: BlobColumn
      }>(),
  )
  let rewrapped = 0
  for (const row of results) {
    if (!previous || row.wrapping_key_id !== previous.id) continue
    const old = {
      wrapping_key_id: row.wrapping_key_id,
      iv: bytes(row.iv),
      wrapped: bytes(row.wrapped),
    }
    const fresh = yield* rewrapDataKey(
      previous,
      current,
      row.environment_id,
      row.version,
      old,
    ).pipe(Effect.orDie)
    const at = yield* now
    const [write] = yield* Effect.promise(() =>
      db.batch([
        db
          .prepare(
            `update data_keys set wrapping_key_id = ?, iv = ?, wrapped = ?
             where environment_id = ? and version = ? and wrapping_key_id = ? and iv = ?`,
          )
          .bind(
            fresh.wrapping_key_id,
            fresh.iv,
            fresh.wrapped,
            row.environment_id,
            row.version,
            old.wrapping_key_id,
            old.iv,
          ),
        auditStatement(
          db,
          at,
          {
            actor,
            action: "rewrap",
            bundle: "*",
            names: [],
            outcome: `ok:${previous.id}->${current.id}`,
            environment_id: row.environment_id,
          },
          { onlyIfChanged: true },
        ),
      ]),
    )
    rewrapped += write.meta.changes
  }
  const left = yield* Effect.promise(() =>
    db
      .prepare("select count(*) as n from data_keys where wrapping_key_id != ?")
      .bind(current.id)
      .first<{ n: number }>(),
  )
  return { rewrapped, remaining: left?.n ?? 0 }
})

// Each live environment's active data key version, by name.
export const listActiveDataKeys = Effect.fnUntraced(function* () {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select e.name, k.version from data_keys k
         join environments e on e.id = k.environment_id and e.retired_at is null
         where k.state = 'active'`,
      )
      .all<{ name: string; version: number }>(),
  )
  return new Map(results.map((row) => [row.name, row.version]))
})

// The wrapping key ids data keys are wrapped with, and how many each wraps.
export const listWrappingKeyIds = Effect.fnUntraced(function* () {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        "select wrapping_key_id as id, count(*) as data_keys from data_keys group by wrapping_key_id order by id",
      )
      .all<{ id: string; data_keys: number }>(),
  )
  return results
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
        `select e.name as bundle, f.name, f.provider, f.issuer, f.subject, f.reference, f.owner,
                f.verified_at, f.updated_at, f.updated_by
         from federations f join environments e on e.id = f.environment_id and e.retired_at is null
         order by e.name, f.name`,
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
    readonly environment_id: string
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
             (environment_id, name, provider, issuer, subject, reference, owner, verified_at, updated_at, updated_by)
           select ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where ${LIVE}`,
        )
        .bind(
          input.environment_id,
          input.name,
          input.provider,
          input.issuer,
          input.subject,
          input.reference,
          input.owner,
          input.verified ? at : null,
          at,
          input.actor,
          input.environment_id,
          input.bundle,
        ),
      auditStatement(
        db,
        at,
        {
          actor: input.actor,
          action: "federation_set",
          bundle: input.bundle,
          names: [input.name],
          outcome: "ok",
          environment_id: input.environment_id,
        },
        { onlyIfChanged: true },
      ),
    ]),
  )
})

export const deleteFederation = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly environment_id: string
  readonly name: string
  readonly actor: string
}) {
  const db = yield* Db
  const at = yield* now
  const [result] = yield* Effect.promise(() =>
    db.batch([
      db
        .prepare("delete from federations where environment_id = ? and name = ?")
        .bind(input.environment_id, input.name),
      auditStatement(
        db,
        at,
        {
          actor: input.actor,
          action: "federation_delete",
          bundle: input.bundle,
          names: [input.name],
          outcome: "ok",
          environment_id: input.environment_id,
        },
        { onlyIfChanged: true },
      ),
    ]),
  )
  return { deleted: result.meta.changes === 1 }
})
