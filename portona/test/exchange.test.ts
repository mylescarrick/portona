import { afterAll, describe, expect } from "bun:test"
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  SignJWT,
} from "jose"
import { Clock, Duration, Effect, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { importMasterKey, MasterKeys } from "../src/crypto"
import { exchange } from "../src/exchange"
import type { RefusalReason } from "../src/refusal"
import { Db, deleteExpiredJtis, setSecret } from "../src/store"
import { Jwks } from "../src/token"
import { effect, TEST_START } from "./effect"
import { Policies } from "../src/policies"
import {
  AUDIENCE,
  githubClaims,
  sign,
  signHs256,
  TEST_POLICIES,
  TestJwks,
  unsigned,
  validClaims,
} from "./issuer"
import { startMiniflare } from "./miniflare"

const { db } = await startMiniflare()
const masterKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const layer = Layer.mergeAll(
  Layer.succeed(Db, db),
  Layer.succeed(Policies, TEST_POLICIES),
  TestJwks,
  Layer.effect(
    MasterKeys,
    Effect.map(importMasterKey(masterKey), (current) => ({ current })),
  ),
)

await Effect.runPromise(
  Effect.gen(function* () {
    yield* setSecret({
      bundle: "acme/sync",
      name: "EMDASH_TOKEN",
      value: "emdash-1",
      actor: "seed",
    })
    yield* setSecret({ bundle: "acme/sync", name: "OTHER", value: "other-1", actor: "seed" })
    yield* setSecret({
      bundle: "acme/deploy",
      name: "DEPLOY_KEY",
      value: "deploy-1",
      actor: "seed",
    })
  }).pipe(Effect.provide(layer)),
)

const lastAudit = () =>
  Effect.promise(() =>
    db
      .prepare("select actor, outcome, names, jti from audit order by id desc limit 1")
      .first<{ actor: string; outcome: string; names: string; jti: string | null }>(),
  )

const auditCount = () =>
  Effect.promise(
    async () => (await db.prepare("select count(*) as n from audit").first<{ n: number }>())!.n,
  )

// Refusals of tokens whose signature never verified write no audit row:
// anyone can send them.
const UNSIGNED: ReadonlyArray<RefusalReason> = [
  "malformed_token",
  "unknown_issuer",
  "alg_not_allowed",
  "unknown_key",
  "bad_signature",
]

// Exchanges a token and expects a refusal for `reason`. If the issuer signed
// the token, the refusal is recorded in the audit log with no secret names;
// otherwise nothing is written.
const expectRefused = (token: string, reason: RefusalReason, outcome: string = reason) =>
  Effect.gen(function* () {
    const before = yield* auditCount()
    const error = yield* Effect.flip(exchange({ token, bundle: "acme/sync", audience: AUDIENCE }))
    expect(error).toMatchObject({ _tag: "Refused", reason })
    if (UNSIGNED.includes(reason)) {
      expect(yield* auditCount()).toBe(before)
    } else {
      expect(yield* auditCount()).toBe(before + 1)
      expect(yield* lastAudit()).toMatchObject({ outcome, names: "[]" })
    }
  })

const mint = (overrides: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const claims = { ...validClaims(yield* Clock.currentTimeMillis), ...overrides }
    for (const [name, value] of Object.entries(overrides))
      if (value === undefined) delete claims[name]
    return yield* Effect.promise(() => sign(claims))
  })

describe("exchange", () => {
  effect(
    "returns the bundle's secrets for a token its policy accepts",
    () =>
      Effect.gen(function* () {
        const result = yield* exchange({
          token: yield* mint(),
          bundle: "acme/sync",
          audience: AUDIENCE,
        })
        expect(result).toEqual({
          secrets: { EMDASH_TOKEN: "emdash-1", OTHER: "other-1" },
          expiresAt: "2026-11-28T00:01:00.000Z",
        })
        expect(yield* lastAudit()).toMatchObject({
          actor: "user:user_test:project:project-test",
          outcome: "ok",
          names: '["EMDASH_TOKEN","OTHER"]',
        })
      }),
    layer,
  )

  effect(
    "accepts a token that expired within the 60 second clock skew",
    () =>
      Effect.gen(function* () {
        const token = yield* mint()
        yield* TestClock.adjust(Duration.seconds(60 + 50))
        yield* exchange({ token, bundle: "acme/sync", audience: AUDIENCE })
      }),
    layer,
  )

  effect(
    "accepts a lifetime of exactly one hour",
    () =>
      Effect.gen(function* () {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
        yield* exchange({
          token: yield* mint({ exp: now + 3600 }),
          bundle: "acme/sync",
          audience: AUDIENCE,
        })
      }),
    layer,
  )
})

describe("exchange refuses", () => {
  effect(
    "a token signed by another key under the issuer's kid",
    () =>
      Effect.gen(function* () {
        const claims = validClaims(yield* Clock.currentTimeMillis)
        yield* expectRefused(
          yield* Effect.promise(() => sign(claims, { key: "other" })),
          "bad_signature",
        )
      }),
    layer,
  )

  effect(
    "a token signed by a key the issuer doesn't publish",
    () =>
      Effect.gen(function* () {
        const claims = validClaims(yield* Clock.currentTimeMillis)
        const token = yield* Effect.promise(() => sign(claims, { key: "other", kid: "other" }))
        yield* expectRefused(token, "unknown_key")
      }),
    layer,
  )

  effect(
    "alg none",
    () =>
      Effect.gen(function* () {
        yield* expectRefused(
          unsigned(validClaims(yield* Clock.currentTimeMillis)),
          "alg_not_allowed",
        )
      }),
    layer,
  )

  effect(
    "HS256",
    () =>
      Effect.gen(function* () {
        const claims = validClaims(yield* Clock.currentTimeMillis)
        yield* expectRefused(yield* Effect.promise(() => signHs256(claims)), "alg_not_allowed")
      }),
    layer,
  )

  effect(
    "RS512 from a published key that names no algorithm",
    () =>
      Effect.gen(function* () {
        // jose would verify this token if Portona did not limit algorithms to
        // RS256: the key is the issuer's and its JWK does not pin an alg.
        const { publicKey, privateKey } = yield* Effect.promise(() => generateKeyPair("RS512"))
        const key = { ...(yield* Effect.promise(() => exportJWK(publicKey))), kid: "rs512" }
        const token = yield* Effect.promise(() =>
          new SignJWT(validClaims(TEST_START))
            .setProtectedHeader({ alg: "RS512", kid: "rs512" })
            .sign(privateKey),
        )
        yield* expectRefused(token, "alg_not_allowed").pipe(
          Effect.provideService(Jwks, () => createLocalJWKSet({ keys: [key] })),
        )
      }),
    layer,
  )

  effect(
    "an unknown issuer, before checking the signature",
    () =>
      Effect.flatMap(mint({ iss: "https://evil.example" }), (t) =>
        expectRefused(t, "unknown_issuer"),
      ),
    layer,
  )

  effect(
    "the wrong audience",
    () => Effect.flatMap(mint({ aud: "urn:portona:other" }), (t) => expectRefused(t, "wrong_aud")),
    layer,
  )

  effect(
    "the wrong project_id",
    () =>
      Effect.flatMap(mint({ project_id: "00000000-0000-0000-0000-000000000000" }), (t) =>
        expectRefused(t, "policy_mismatch", "policy_mismatch:project_id"),
      ),
    layer,
  )

  effect(
    "the wrong user_id",
    () =>
      Effect.flatMap(mint({ user_id: "user_someone_else" }), (t) =>
        expectRefused(t, "policy_mismatch", "policy_mismatch:user_id"),
      ),
    layer,
  )

  effect(
    "no token_use",
    () =>
      Effect.flatMap(mint({ token_use: undefined }), (t) =>
        expectRefused(t, "policy_mismatch", "policy_mismatch:token_use"),
      ),
    layer,
  )

  effect(
    "an expired token, beyond the clock skew",
    () =>
      Effect.gen(function* () {
        const token = yield* mint()
        yield* TestClock.adjust(Duration.seconds(60 + 61))
        yield* expectRefused(token, "expired")
      }),
    layer,
  )

  effect(
    "a lifetime longer than one hour",
    () =>
      Effect.gen(function* () {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
        yield* expectRefused(yield* mint({ exp: now + 3601 }), "lifetime_too_long")
      }),
    layer,
  )

  effect(
    "a token issued in the future, beyond the clock skew",
    () =>
      Effect.gen(function* () {
        const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
        yield* expectRefused(
          yield* mint({ iat: now + 120, exp: now + 180 }),
          "not_yet_valid",
          "not_yet_valid:iat",
        )
      }),
    layer,
  )

  effect(
    "a jti that was already used",
    () =>
      Effect.gen(function* () {
        const token = yield* mint()
        yield* exchange({ token, bundle: "acme/sync", audience: AUDIENCE })
        yield* expectRefused(token, "replayed_jti")
      }),
    layer,
  )

  effect(
    "a bundle no policy covers, as it refuses any other",
    () =>
      Effect.gen(function* () {
        // "constructor" is a key every object inherits; it must not count as a bundle.
        for (const bundle of ["acme/nope", "constructor"]) {
          const error = yield* Effect.flip(
            exchange({ token: yield* mint(), bundle, audience: AUDIENCE }),
          )
          expect(error).toMatchObject({ _tag: "Refused", reason: "unknown_bundle" })
          expect(yield* lastAudit()).toMatchObject({ outcome: "unknown_bundle", names: "[]" })
        }
      }),
    layer,
  )
})

describe("replay protection", () => {
  effect(
    "a token its policy refuses is used up, so it cannot be tried against another bundle",
    () =>
      Effect.gen(function* () {
        const token = yield* mint()
        const error = yield* Effect.flip(
          exchange({ token, bundle: "acme/deploy", audience: AUDIENCE }),
        )
        expect(error).toMatchObject({ _tag: "Refused", reason: "policy_mismatch" })
        yield* expectRefused(token, "replayed_jti")
      }),
    layer,
  )

  // A D1 whose inserts into `table` fail, as when D1 is overloaded.
  const failingInserts = (table: string) =>
    new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") return Reflect.get(target, prop, receiver) as unknown
        return (sql: string) =>
          target.prepare(sql.startsWith(`insert into ${table} `) ? "select * from missing" : sql)
      },
    })

  for (const table of ["used_jti", "audit"]) {
    effect(
      `grants nothing when the ${table} write fails`,
      () =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            exchange({ token: yield* mint(), bundle: "acme/sync", audience: AUDIENCE }),
          ).pipe(Effect.provideService(Db, failingInserts(table)))
          expect(exit._tag).toBe("Failure")
        }),
      layer,
    )
  }

  effect(
    "keeps a used jti through the clock skew, even across the daily cleanup",
    () =>
      Effect.gen(function* () {
        const token = yield* mint()
        yield* exchange({ token, bundle: "acme/sync", audience: AUDIENCE })
        // Past exp but inside the skew: the token would still verify.
        yield* TestClock.adjust(Duration.seconds(60 + 30))
        yield* deleteExpiredJtis()
        yield* expectRefused(token, "replayed_jti")
        // Once no clock could accept the token, its jti can go.
        yield* TestClock.adjust(Duration.seconds(60))
        yield* deleteExpiredJtis()
        const { jti } = decodeJwt(token)
        const row = yield* Effect.promise(() =>
          db.prepare("select 1 from used_jti where jti = ?").bind(jti).first(),
        )
        expect(row).toBeNull()
      }),
    layer,
  )

  effect(
    "lets exactly one of two concurrent uses of a token through",
    () =>
      Effect.gen(function* () {
        const token = yield* mint()
        const attempt = Effect.exit(exchange({ token, bundle: "acme/sync", audience: AUDIENCE }))
        const results = yield* Effect.all([attempt, attempt], { concurrency: 2 })
        expect(results.map((r) => r._tag).sort()).toEqual(["Failure", "Success"])
      }),
    layer,
  )
})

describe("GitHub Actions", () => {
  const mintGitHub = (overrides: Record<string, unknown> = {}) =>
    Effect.gen(function* () {
      const claims = { ...githubClaims(yield* Clock.currentTimeMillis), ...overrides }
      for (const [name, value] of Object.entries(overrides))
        if (value === undefined) delete claims[name]
      return yield* Effect.promise(() => sign(claims))
    })
  const refusedFor = (bundle: string, token: string, reason: RefusalReason, outcome: string) =>
    Effect.gen(function* () {
      const before = yield* auditCount()
      const error = yield* Effect.flip(exchange({ token, bundle, audience: AUDIENCE }))
      expect(error).toMatchObject({ _tag: "Refused", reason })
      expect(yield* auditCount()).toBe(before + 1)
      expect(yield* lastAudit()).toMatchObject({ outcome, names: "[]" })
    })
  const usedJti = (key: string) =>
    Effect.promise(() =>
      db.prepare("select 1 as hit from used_jti where jti = ?").bind(key).first(),
    )

  effect(
    "returns the bundle to the workflow, branch, environment and event its policy pins",
    () =>
      Effect.gen(function* () {
        const token = yield* mintGitHub()
        const result = yield* exchange({ token, bundle: "acme/deploy", audience: AUDIENCE })
        expect(result.secrets).toEqual({ DEPLOY_KEY: "deploy-1" })
        expect(yield* lastAudit()).toMatchObject({
          actor: "repo:acme/webapp:environment:staging",
          outcome: "ok",
          names: '["DEPLOY_KEY"]',
        })
        // Recorded under the issuer, so it cannot collide with an Amp jti.
        const { jti } = decodeJwt(token)
        expect(yield* usedJti(`github-actions:${jti}`)).toEqual({ hit: 1 })
      }),
    layer,
  )

  // Each pinned claim, changed as an attacker or a misconfigured job would.
  for (const [claim, value] of [
    ["repository_owner_id", "6666"], // the same repository name under another owner
    ["repository_id", "3003"], // a fork, or a deleted and re-registered repository
    ["ref", "refs/pull/7/merge"],
    ["environment", "production"],
    ["workflow_ref", "acme/webapp/.github/workflows/lint.yml@refs/heads/main"],
    ["event_name", "pull_request_target"],
  ] as const) {
    effect(
      `refuses a token whose ${claim} differs`,
      () =>
        Effect.gen(function* () {
          // job_workflow_ref follows workflow_ref, as GitHub sets it for a
          // workflow that is not reusable, so only the policy can refuse it.
          const overrides =
            claim === "workflow_ref"
              ? { workflow_ref: value, job_workflow_ref: value }
              : { [claim]: value }
          yield* refusedFor(
            "acme/deploy",
            yield* mintGitHub(overrides),
            "policy_mismatch",
            `policy_mismatch:${claim}`,
          )
        }),
      layer,
    )
  }

  effect(
    "refuses a job in a reusable workflow, which the pinned workflow_ref does not cover",
    () =>
      Effect.gen(function* () {
        const token = yield* mintGitHub({
          job_workflow_ref: "other-org/shared/.github/workflows/deploy.yml@refs/heads/main",
        })
        yield* refusedFor("acme/deploy", token, "invalid_claim", "invalid_claim:job_workflow_ref")
        yield* refusedFor(
          "acme/deploy",
          yield* mintGitHub({ job_workflow_ref: undefined }),
          "missing_claim",
          "missing_claim:job_workflow_ref",
        )
      }),
    layer,
  )

  effect(
    "refuses a token from another issuer than the policy's, even carrying its claims",
    () =>
      Effect.gen(function* () {
        const githubShaped = TEST_POLICIES["acme/deploy"].claims
        yield* refusedFor(
          "acme/deploy",
          yield* mint(githubShaped),
          "policy_mismatch",
          "policy_mismatch:issuer",
        )
        const ampShaped = TEST_POLICIES["acme/sync"].claims
        yield* refusedFor(
          "acme/sync",
          yield* mintGitHub(ampShaped),
          "policy_mismatch",
          "policy_mismatch:issuer",
        )
      }),
    layer,
  )

  effect(
    "keeps each issuer's tokens single-use without colliding, and Amp's jtis where v0.2 kept them",
    () =>
      Effect.gen(function* () {
        const jti = crypto.randomUUID()
        const amp = yield* mint({ jti })
        const github = yield* mintGitHub({ jti })
        yield* exchange({ token: amp, bundle: "acme/sync", audience: AUDIENCE })
        yield* exchange({ token: github, bundle: "acme/deploy", audience: AUDIENCE })
        // Unprefixed, so a Worker rolled back to v0.2.3 still refuses a replay.
        expect(yield* usedJti(jti)).toEqual({ hit: 1 })
        yield* refusedFor("acme/deploy", github, "replayed_jti", "replayed_jti")
      }),
    layer,
  )
})

// A JWKS URL that answers with an error, as Amp's would during an outage.
const failingJwks = Bun.serve({ port: 0, fetch: () => new Response("down", { status: 500 }) })
afterAll(() => failingJwks.stop())

for (const [name, getKey] of [
  ["unreachable", () => Promise.reject(new TypeError("fetch failed"))],
  ["answering HTTP 500", createRemoteJWKSet(new URL(`http://localhost:${failingJwks.port}/jwks`))],
] as const) {
  effect(
    `a JWKS ${name} is the broker's error, not a refused token, and writes no audit row`,
    () =>
      Effect.gen(function* () {
        const before = yield* auditCount()
        const error = yield* Effect.flip(
          exchange({ token: yield* mint(), bundle: "acme/sync", audience: AUDIENCE }),
        ).pipe(Effect.provideService(Jwks, () => getKey))
        expect(error._tag).toBe("JwksUnavailable")
        expect(yield* auditCount()).toBe(before)
      }),
    layer,
  )
}

effect(
  "a ciphertext copied into another row fails to decrypt",
  () =>
    Effect.gen(function* () {
      const copy = (from: string, to: string) =>
        Effect.promise(() =>
          db
            .prepare(
              `update secrets set (iv, ciphertext) =
                 (select iv, ciphertext from secrets where bundle = 'acme/sync' and name = ?)
               where bundle = 'acme/sync' and name = ?`,
            )
            .bind(from, to)
            .run(),
        )
      const saved = yield* Effect.promise(() =>
        db.prepare("select iv, ciphertext from secrets where name = 'OTHER'").first(),
      )
      yield* copy("EMDASH_TOKEN", "OTHER")
      const error = yield* Effect.flip(
        exchange({ token: yield* mint(), bundle: "acme/sync", audience: AUDIENCE }),
      ).pipe(
        Effect.ensuring(
          Effect.promise(() =>
            db
              .prepare("update secrets set iv = ?, ciphertext = ? where name = 'OTHER'")
              .bind(saved!.iv, saved!.ciphertext)
              .run(),
          ),
        ),
      )
      expect(error).toMatchObject({ _tag: "DecryptFailed", name: "OTHER" })
      expect(yield* lastAudit()).toMatchObject({ outcome: "error:DecryptFailed", names: "[]" })
    }),
  layer,
)
