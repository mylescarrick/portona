import { Clock, Effect } from "effect"
import type { AccessConfig } from "./policies"
import { Db } from "./store"

// The environment ledger: which ID each name has had. Secrets are stored by
// name until M3 keys them by ID, so a configuration that renames an
// environment, or recreates a name under a new ID, would otherwise hand the
// old name's secrets to whatever now holds it. The ledger records the first
// (ID, name) pair the Worker sees and refuses any configuration that
// disagrees with it, until the old name is retired (bin/portona-ledger.ts).

export type LedgerRow = {
  readonly id: string
  readonly name: string
  readonly first_seen_at: string
  readonly retired_at: string | null
}

// How the configuration's (id, name) disagrees with the ledger:
// - retired: the ID was retired and can't be used again;
// - renamed: the ledger has this ID under another name;
// - recreated: the ledger has this name live under another ID.
export type Conflict = {
  readonly kind: "retired" | "renamed" | "recreated"
  readonly ledger: { readonly id: string; readonly name: string }
}

// undefined when the ledger has exactly this pair live; "unrecorded" when it
// has neither the ID nor the live name.
export const conflictOf = (
  rows: ReadonlyArray<LedgerRow>,
  id: string,
  name: string,
): Conflict | "unrecorded" | undefined => {
  const byId = rows.find((row) => row.id === id)
  if (byId?.retired_at) return { kind: "retired", ledger: byId }
  if (byId && byId.name !== name) return { kind: "renamed", ledger: byId }
  const byName = rows.find((row) => row.name === name && !row.retired_at && row.id !== id)
  if (byName) return { kind: "recreated", ledger: byName }
  return byId ? undefined : "unrecorded"
}

const rowsFor = (db: D1Database, id: string, name: string) =>
  Effect.promise(async () => {
    const { results } = await db
      .prepare(
        `select id, name, first_seen_at, retired_at from environments
         where id = ? or (name = ? and retired_at is null)`,
      )
      .bind(id, name)
      .all<LedgerRow>()
    return results
  })

// Checks a configured environment against the ledger, recording it first if
// the ledger has neither its ID nor its name. Returns the conflict, if any.
// Two Workers recording conflicting pairs at once can't both succeed: the
// primary key and the live-name index let one insert through, and the other
// then reads it back as a conflict.
export const recordEnvironment = Effect.fnUntraced(function* (id: string, name: string) {
  const db = yield* Db
  let state = conflictOf(yield* rowsFor(db, id, name), id, name)
  if (state === "unrecorded") {
    const at = new Date(yield* Clock.currentTimeMillis).toISOString()
    yield* Effect.promise(() =>
      db
        .prepare("insert or ignore into environments (id, name, first_seen_at) values (?, ?, ?)")
        .bind(id, name, at)
        .run(),
    )
    state = conflictOf(yield* rowsFor(db, id, name), id, name)
  }
  // Still unrecorded only if the insert vanished; never treat that as a match.
  if (state === "unrecorded") return yield* Effect.die(new Error(`ledger did not record ${id}`))
  return state
})

export const listLedger = Effect.fnUntraced(function* () {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare("select id, name, first_seen_at, retired_at from environments order by name, id")
      .all<LedgerRow>(),
  )
  return results
})

// The D1 batch that retires a name, for `cf d1 query <id> --batch @file`. In
// one transaction it records an audit row listing the secrets let go, deletes
// the name's secrets and federations, and marks its live ledger row retired,
// so the name can be configured under a new ID. It fails, changing nothing,
// if the name has no live ledger row.
export const retireBatch = (name: string, retiredAt: string, actor: string) => {
  const live = "exists (select 1 from environments where name = ? and retired_at is null)"
  return [
    {
      // name is NOT NULL, so this insert fails the batch when there is no live row.
      sql: `insert into environments (id, name, first_seen_at)
            select 'missing', null, '' where not ${live}`,
      params: [name],
    },
    {
      sql: `insert into audit (at, actor, action, bundle, names, outcome)
            select ?, ?, 'retire', ?,
              (select json_group_array(name) from (select name from secrets where bundle = ? order by name)),
              'ok:' || (select id from environments where name = ? and retired_at is null)`,
      params: [retiredAt, actor, name, name, name],
    },
    { sql: "delete from secrets where bundle = ?", params: [name] },
    // The live ID's data-keyed copies and data keys go with them.
    {
      sql: `delete from secrets_v2 where environment_id =
              (select id from environments where name = ? and retired_at is null)`,
      params: [name],
    },
    {
      sql: `delete from data_keys where environment_id =
              (select id from environments where name = ? and retired_at is null)`,
      params: [name],
    },
    { sql: "delete from federations where bundle = ?", params: [name] },
    {
      sql: "update environments set retired_at = ? where name = ? and retired_at is null",
      params: [retiredAt, name],
    },
  ]
}

// The daily cron's pass: records every configured environment with an ID,
// and fails, naming each conflict, if any disagrees with the ledger.
export const recordConfigured = Effect.fnUntraced(function* (access: AccessConfig) {
  const conflicts: Array<string> = []
  for (const [name, { id }] of Object.entries(access.environments)) {
    if (!id) continue
    const conflict = yield* recordEnvironment(id, name)
    if (conflict) {
      conflicts.push(
        `${name} (${id}) is ${conflict.kind}: the ledger has ${conflict.ledger.name} (${conflict.ledger.id})`,
      )
    }
  }
  if (conflicts.length > 0) {
    return yield* Effect.die(new Error(`environment ledger conflicts:\n${conflicts.join("\n")}`))
  }
})
