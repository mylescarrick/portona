import { Clock, Context, Effect, Option, Schema } from "effect"
import {
  decrypt,
  encrypt,
  encryptWithDataKey,
  MasterKeys,
  unwrapDataKey,
  wrapNewDataKey,
  Wrapping,
  type Encrypted,
  type SecretRef,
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
    | "reencrypt"
    | "details"
    | "federation_set"
    | "federation_delete"
    | "backfill"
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

// A row's data-keyed copy, with the wrapped data key that decrypts it.
export type DataKeyedCopy = {
  readonly environment_id: string
  readonly data_key_version: number
  readonly iv: Uint8Array<ArrayBuffer>
  readonly ciphertext: Uint8Array<ArrayBuffer>
  readonly key: WrappedKey
}

type CopyColumns = {
  copy_version: number | null
  copy_iv: BlobColumn | null
  copy_ciphertext: BlobColumn | null
  wrapping_key_id: string | null
  key_iv: BlobColumn | null
  wrapped: BlobColumn | null
}

// An environment's rows, still encrypted: those named, or all of them. At
// most 64 names, within D1's limit on bound parameters.
//
// Given the environment's ID, each row also carries its data-keyed copy, but
// only once the backfill has switched the environment's reads, while the
// ledger holds the ID live under this name, and while the copy is of this
// very row: the same version and the IV of the row it was written beside. A
// copy left stale, by a release that writes `secrets` alone or by a restore,
// is never returned. One query, so a row and its copy are read together.
export const loadBundle = Effect.fnUntraced(function* (
  bundle: string,
  names?: ReadonlyArray<string>,
  environmentId?: string,
) {
  const db = yield* Db
  const only = names ? ` and s.name in (${names.map(() => "?").join(", ")})` : ""
  const copies = environmentId
    ? `, v.data_key_version as copy_version, v.iv as copy_iv, v.ciphertext as copy_ciphertext,
         k.wrapping_key_id, k.iv as key_iv, k.wrapped
       from secrets s
       left join environments e on e.id = ? and e.name = s.bundle and e.retired_at is null
         and e.data_key_reads_at is not null
       left join secrets_v2 v on v.environment_id = e.id and v.name = s.name
         and v.version = s.version and v.legacy_iv = s.iv
       left join data_keys k on k.environment_id = v.environment_id
         and k.version = v.data_key_version and k.state != 'retired'`
    : " from secrets s"
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select s.bundle, s.name, s.version, s.key_id, s.iv, s.ciphertext${copies}
         where s.bundle = ?${only} order by s.name`,
      )
      .bind(...(environmentId ? [environmentId] : []), bundle, ...(names ?? []))
      .all<StoredRow & Partial<CopyColumns>>(),
  )
  return results.map(
    ({ copy_version, copy_iv, copy_ciphertext, wrapping_key_id, key_iv, wrapped, ...row }) => ({
      ...toSecretRow(row),
      copy:
        environmentId && copy_version != null && wrapping_key_id && key_iv && wrapped
          ? ({
              environment_id: environmentId,
              data_key_version: copy_version,
              iv: new Uint8Array(copy_iv!),
              ciphertext: new Uint8Array(copy_ciphertext!),
              key: {
                wrapping_key_id,
                iv: new Uint8Array(key_iv),
                wrapped: new Uint8Array(wrapped),
              },
            } satisfies DataKeyedCopy)
          : undefined,
    }),
  )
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
  // Whether it has a current data-keyed copy, under the ID the ledger holds
  // live for its environment.
  readonly data_keyed: boolean
} & SecretDetails

// A `secrets` row (as `s`) has a current data-keyed copy.
const HAS_COPY = `exists (select 1 from environments e
    join secrets_v2 v on v.environment_id = e.id and v.name = s.name
      and v.version = s.version and v.legacy_iv = s.iv
    where e.name = s.bundle and e.retired_at is null)`

// What the admin pages show about stored secrets: never their values.
export const listSecrets = Effect.fnUntraced(function* () {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select bundle, name, version, key_id, updated_at, updated_by, owner, expires_at, notes,
                ${HAS_COPY} as data_keyed
         from secrets s order by bundle, name`,
      )
      .all<Omit<SecretInfo, "data_keyed"> & { data_keyed: number }>(),
  )
  return results.map((row): SecretInfo => ({ ...row, data_keyed: row.data_keyed === 1 }))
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

// M3 phase 2: the environment's active data key, unwrapped, creating it if
// it has none. The environment must be live in the ledger under this name,
// so a data-keyed copy can never be written for an ID the ledger hasn't
// pinned to the name.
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
           where exists (select 1 from environments where id = ? and name = ? and retired_at is null)`,
        )
        .bind(
          environmentId,
          wrapped.wrapping_key_id,
          wrapped.iv,
          wrapped.wrapped,
          createdAt,
          environmentId,
          bundle,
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
    iv: new Uint8Array(row.iv),
    wrapped: new Uint8Array(row.wrapped),
  }).pipe(Effect.orDie)
  return { version: row.version, key }
})

export class WriteConflict extends Schema.TaggedError<WriteConflict>()("WriteConflict", {
  bundle: Schema.String,
  name: Schema.String,
}) {}

// Encrypts and stores a value as the next version of its secret. The write
// only applies if the version is still the one read, and its audit row is
// written in the same transaction only if it applied; a lost race retries
// with the new version.
//
// With a wrapping key bound and the environment's ID given, the same batch
// also writes the value under the environment's data key to secrets_v2, only
// if the legacy write applied. Reads still use `secrets`, which stays
// complete, so any earlier release can be redeployed.
export const setSecret = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly name: string
  readonly value: string
  readonly actor: string
  readonly environment_id?: string | undefined
}) {
  const db = yield* Db
  const wrapping = yield* Effect.serviceOption(Wrapping)
  const dataKey =
    input.environment_id && Option.isSome(wrapping)
      ? yield* activeDataKey(input.environment_id, input.bundle).pipe(
          Effect.provideService(Wrapping, wrapping.value),
        )
      : undefined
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
    const dataKeyed =
      dataKey && input.environment_id
        ? {
            environment_id: input.environment_id,
            ...(yield* encryptWithDataKey(
              dataKey.key,
              { environment_id: input.environment_id, name: input.name, version },
              input.value,
            )),
          }
        : undefined
    // After the legacy write: applies only if it changed a row, and copies
    // that row's details.
    const writeDataKeyed = dataKeyed
      ? [
          db
            .prepare(
              `insert into secrets_v2 (environment_id, name, version, data_key_version, iv, ciphertext,
                 legacy_iv, owner, expires_at, notes, updated_at, updated_by)
               select ?, ?, ?, ?, ?, ?, ?, s.owner, s.expires_at, s.notes, ?, ?
               from secrets s where s.bundle = ? and s.name = ? and changes() > 0
               on conflict (environment_id, name) do update set
                 version = excluded.version, data_key_version = excluded.data_key_version,
                 iv = excluded.iv, ciphertext = excluded.ciphertext, legacy_iv = excluded.legacy_iv,
                 owner = excluded.owner, expires_at = excluded.expires_at, notes = excluded.notes,
                 updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
            )
            .bind(
              dataKeyed.environment_id,
              input.name,
              version,
              dataKey!.version,
              dataKeyed.iv,
              dataKeyed.ciphertext,
              encrypted.iv,
              at,
              input.actor,
              input.bundle,
              input.name,
            ),
        ]
      : []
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
        ...writeDataKeyed,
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

// M3 phase 3: copies one `secrets` row, read with its version and IV, to
// secrets_v2 under the environment's data key. The copy applies only if the
// row still has that version and IV, the same compare-and-swap as
// re-encryption, so a write that lands in the meantime is never overwritten
// with the value read before it. It replaces a stale copy. Returns whether it
// applied; only a copy that applied is audited.
export const copyToDataKey = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly name: string
  readonly version: number
  readonly iv: Uint8Array<ArrayBuffer>
  readonly value: string
  readonly environment_id: string
  readonly actor: string
}) {
  const db = yield* Db
  const dataKey = yield* activeDataKey(input.environment_id, input.bundle)
  const encrypted = yield* encryptWithDataKey(
    dataKey.key,
    { environment_id: input.environment_id, name: input.name, version: input.version },
    input.value,
  )
  const at = yield* now
  const [write] = yield* Effect.promise(() =>
    db.batch([
      db
        .prepare(
          `insert into secrets_v2 (environment_id, name, version, data_key_version, iv, ciphertext,
             legacy_iv, owner, expires_at, notes, updated_at, updated_by)
           select ?, s.name, s.version, ?, ?, ?, s.iv, s.owner, s.expires_at, s.notes,
             s.updated_at, s.updated_by
           from secrets s where s.bundle = ? and s.name = ? and s.version = ? and s.iv = ?
           on conflict (environment_id, name) do update set
             version = excluded.version, data_key_version = excluded.data_key_version,
             iv = excluded.iv, ciphertext = excluded.ciphertext, legacy_iv = excluded.legacy_iv,
             owner = excluded.owner, expires_at = excluded.expires_at, notes = excluded.notes,
             updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        )
        .bind(
          input.environment_id,
          dataKey.version,
          encrypted.iv,
          encrypted.ciphertext,
          input.bundle,
          input.name,
          input.version,
          input.iv,
        ),
      auditStatement(
        db,
        at,
        {
          actor: input.actor,
          action: "backfill",
          bundle: input.bundle,
          names: [input.name],
          outcome: "ok",
        },
        { onlyIfChanged: true },
      ),
    ]),
  )
  return write.meta.changes === 1
})

// Legacy rows with no current data-keyed copy: those of one environment, or
// of every environment. Still encrypted.
export const loadUncopied = Effect.fnUntraced(function* (bundle?: string) {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select bundle, name, version, key_id, iv, ciphertext from secrets s
         where not ${HAS_COPY}${bundle === undefined ? "" : " and s.bundle = ?"}
         order by bundle, name`,
      )
      .bind(...(bundle === undefined ? [] : [bundle]))
      .all<StoredRow>(),
  )
  return results.map((row): SecretRow => toSecretRow(row))
})

// Switches an environment's reads to its data-keyed copies, if the ledger
// holds its ID live under this name and every one of its `secrets` rows has a
// current copy, checked in the same statement. Returns whether it switched
// now; an environment already switched stays so, and is audited once.
export const switchDataKeyReads = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly environment_id: string
  readonly actor: string
}) {
  const db = yield* Db
  const at = yield* now
  const [result] = yield* Effect.promise(() =>
    db.batch([
      db
        .prepare(
          `update environments set data_key_reads_at = ?
           where id = ? and name = ? and retired_at is null and data_key_reads_at is null
             and not exists (select 1 from secrets s where s.bundle = ? and not ${HAS_COPY})`,
        )
        .bind(at, input.environment_id, input.bundle, input.bundle),
      auditStatement(
        db,
        at,
        {
          actor: input.actor,
          action: "backfill",
          bundle: input.bundle,
          names: [],
          outcome: "ok:reads_switched",
        },
        { onlyIfChanged: true },
      ),
    ]),
  )
  return result.meta.changes === 1
})

// The live environments whose reads come from data-keyed copies.
export const listDataKeyReads = Effect.fnUntraced(function* () {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        "select name from environments where retired_at is null and data_key_reads_at is not null",
      )
      .all<{ name: string }>(),
  )
  return results.map((row) => row.name)
})

// Returns whether there was a secret to delete; only a deletion is audited.
export const deleteSecret = Effect.fnUntraced(function* (input: {
  readonly bundle: string
  readonly name: string
  readonly actor: string
  readonly environment_id?: string | undefined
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
      ...(input.environment_id
        ? [
            db
              .prepare("delete from secrets_v2 where environment_id = ? and name = ?")
              .bind(input.environment_id, input.name),
          ]
        : []),
    ]),
  )
  return { deleted: result.meta.changes === 1 }
})

// Sets a secret's inventory details, replacing all three. Returns whether
// the secret exists; only a change to an existing secret is audited.
export const setDetails = Effect.fnUntraced(function* (
  input: {
    readonly bundle: string
    readonly name: string
    readonly actor: string
    readonly environment_id?: string | undefined
  } & SecretDetails,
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
      ...(input.environment_id
        ? [
            db
              .prepare(
                "update secrets_v2 set owner = ?, expires_at = ?, notes = ? where environment_id = ? and name = ?",
              )
              .bind(input.owner, input.expires_at, input.notes, input.environment_id, input.name),
          ]
        : []),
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
        // The data-keyed copy stays current: it follows its legacy row's IV.
        db
          .prepare("update secrets_v2 set legacy_iv = ? where name = ? and legacy_iv = ?")
          .bind(encrypted.iv, row.name, row.iv),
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
