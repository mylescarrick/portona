import { describe, expect, test } from "bun:test"
import { decodeJwt } from "jose"
import { Effect, Layer } from "effect"
import { importMasterKey, MasterKeys } from "../src/crypto"
import { exchange } from "../src/exchange"
import { Access, loadAccess } from "../src/policies"
import { Db, listAudit, setDetails, setSecret } from "../src/store"
import { AUDIENCE, sign, TEST_POLICIES, TestJwks, validClaims } from "./issuer"
import { applyMigrations, startMiniflare } from "./miniflare"
import frozen from "./fixtures/backup-v0.3.0.json" with { type: "json" }
import { FIXTURE_KEYS } from "./fixtures/keys"

// Only 0001, as a v0.3 deployment has it; the upgrade test applies the rest.
const { db } = await startMiniflare({ migrations: (file) => file < "migrations/0002" })

test("a reused jti fails to insert", async () => {
  const insert = db.prepare("insert into used_jti (jti, expires_at) values (?, ?)")
  await insert.bind("jti-1", 100).run()
  await expect(insert.bind("jti-1", 200).run()).rejects.toThrow(/UNIQUE/)
})

// v0.3.0's statements, copied from its src/store.ts, as a deployment running
// v0.3 writes and reads its database. They stay as they are: they stand for
// a release already deployed.
const V0_3 = {
  setSecret: `insert into secrets (bundle, name, version, key_id, iv, ciphertext, updated_at, updated_by)
             values (?, ?, ?, ?, ?, ?, ?, ?)
             on conflict (bundle, name) do update set
               version = excluded.version, key_id = excluded.key_id, iv = excluded.iv,
               ciphertext = excluded.ciphertext, updated_at = excluded.updated_at,
               updated_by = excluded.updated_by
             where secrets.version = ?`,
  audit: `insert into audit (at, actor, thread_id, action, bundle, names, outcome, jti)
       select ?, ?, ?, ?, ?, ?, ?, ?`,
  claimJti: "insert into used_jti (jti, expires_at) values (?, ?)",
  loadBundle:
    "select bundle, name, version, key_id, iv, ciphertext from secrets where bundle = ? order by name",
  listSecrets:
    "select bundle, name, version, key_id, updated_at, updated_by from secrets order by bundle, name",
  listAudit: `select id, at, actor, thread_id, action, bundle, names, outcome from audit
         where id < ? order by id desc limit ?`,
  delete: "delete from secrets where bundle = ? and name = ?",
}

const unhex = (hex: string) => Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16))

// 0003 and 0004 only add tables (the ledger, data keys and secrets_v2), so
// the same upgrade covers them: v0.4's and v0.5's statements are v0.3's plus
// the details, federations and ledger, and none of them read the new tables.
// v0.6 keeps `secrets` complete, so a rollback to any of them reads it as before.
describe("upgrading a v0.3 database to today's schema", () => {
  test("keeps its secrets, audit history and used tokens, and v0.3 still works on it", async () => {
    const keys = {
      current: await Effect.runPromise(importMasterKey(FIXTURE_KEYS.current)),
      previous: await Effect.runPromise(importMasterKey(FIXTURE_KEYS.previous)),
    }

    // v0.3 at work: it stored a secret (ciphertext v0.3 wrote), granted an
    // exchange, and used a token that is still live.
    const row = frozen.secrets.find((r) => r.name === "EMDASH_TOKEN")!
    await db
      .prepare(V0_3.setSecret)
      .bind(
        row.bundle,
        row.name,
        row.version,
        row.key_id,
        unhex(row.iv),
        unhex(row.ciphertext),
        row.updated_at,
        row.updated_by,
        null,
      )
      .run()
    const live = await sign(validClaims(Date.now()))
    const { jti, exp } = decodeJwt(live)
    await db
      .prepare(V0_3.claimJti)
      .bind(jti, exp! + 60)
      .run()
    await db
      .prepare(V0_3.audit)
      .bind(
        "2026-11-28T00:00:00.000Z",
        "user:user_test:project:project-test",
        "T-v03",
        "exchange",
        "acme/sync",
        '["EMDASH_TOKEN"]',
        "ok",
        jti,
      )
      .run()

    await applyMigrations(db, (file) => file >= "migrations/0002")

    const layer = Layer.mergeAll(
      Layer.succeed(Db, db),
      Layer.succeed(MasterKeys, keys),
      Layer.effect(Access, loadAccess(TEST_POLICIES, undefined)),
      TestJwks,
    )
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.runPromise(Effect.provide(effect, layer) as Effect.Effect<A, E, never>)

    // M2 grants the secret v0.3 stored, by name and as the whole environment.
    for (const names of [["EMDASH_TOKEN"], undefined]) {
      const result = await run(
        exchange({
          token: await sign(validClaims(Date.now())),
          environment: "acme/sync",
          names,
          audience: AUDIENCE,
        }),
      )
      expect(result.secrets).toEqual({ EMDASH_TOKEN: "emdash-v2 ✓" })
    }
    // ...refuses the token v0.3 already used...
    const replay = await run(
      Effect.flip(exchange({ token: live, environment: "acme/sync", audience: AUDIENCE })),
    )
    expect(replay).toMatchObject({ _tag: "Refused", reason: "replayed_jti" })
    // ...and keeps v0.3's audit history.
    const history = await run(listAudit(undefined, 50))
    expect(history.at(-1)).toMatchObject({
      actor: "user:user_test:project:project-test",
      thread_id: "T-v03",
      names: ["EMDASH_TOKEN"],
      outcome: "ok",
      environment_id: null,
      grant_ids: null,
    })

    // Rolled back to v0.3, the release still reads and writes, including rows
    // M2 wrote with details.
    await run(
      Effect.andThen(
        setSecret({ bundle: "acme/sync", name: "M2_TOKEN", value: "m2", actor: "admin" }),
        setDetails({
          bundle: "acme/sync",
          name: "M2_TOKEN",
          owner: "Ops",
          expires_at: "2027-06-30",
          notes: null,
          actor: "admin",
        }),
      ),
    )
    const written = await db
      .prepare(V0_3.setSecret)
      .bind(
        "acme/sync",
        "V03_TOKEN",
        1,
        row.key_id,
        unhex(row.iv),
        unhex(row.ciphertext),
        "t",
        "v0.3",
        null,
      )
      .run()
    expect(written.meta.changes).toBe(1)
    await db
      .prepare(V0_3.audit)
      .bind(
        "2026-11-29T00:00:00.000Z",
        "admin",
        null,
        "set",
        "acme/sync",
        '["V03_TOKEN"]',
        "ok",
        null,
      )
      .run()
    const { results: loaded } = await db.prepare(V0_3.loadBundle).bind("acme/sync").all()
    expect(loaded.map((r) => r.name)).toEqual(["EMDASH_TOKEN", "M2_TOKEN", "V03_TOKEN"])
    const { results: listed } = await db.prepare(V0_3.listSecrets).all()
    expect(listed).toHaveLength(3)
    const { results: audit } = await db
      .prepare(V0_3.listAudit)
      .bind(Number.MAX_SAFE_INTEGER, 50)
      .all()
    expect(audit[0]).toMatchObject({ actor: "admin", names: '["V03_TOKEN"]' })
    expect((await db.prepare(V0_3.delete).bind("acme/sync", "M2_TOKEN").run()).meta.changes).toBe(1)
  })
})
