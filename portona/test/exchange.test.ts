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
import { importWrappingKey, Wrapping } from "../src/crypto"
import { recordEnvironment } from "../src/ledger"
import { exchange } from "../src/exchange"
import type { RefusalReason } from "../src/refusal"
import { Db, deleteExpiredJtis, setSecret } from "../src/store"
import { type Claims, Jwks } from "../src/token"
import { effect, TEST_START } from "./effect"
import { Access, allowedBy, loadAccess } from "../src/policies"
import {
  AUDIENCE,
  GRAPH_EXPIRES,
  githubClaims,
  sign,
  signHs256,
  TEST_ACCESS,
  TestJwks,
  unsigned,
  validClaims,
} from "./issuer"
import { startMiniflare } from "./miniflare"

const { db } = await startMiniflare()
const wrappingKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const layer = Layer.mergeAll(
  Layer.succeed(Db, db),
  Layer.effect(Access, loadAccess(TEST_ACCESS)),
  TestJwks,
  Layer.effect(
    Wrapping,
    Effect.map(importWrappingKey(wrappingKey, AUDIENCE), (current) => ({ current })),
  ),
)

const SEEDS = [
  ["acme/sync", "EMDASH_TOKEN", "emdash-1"],
  ["acme/sync", "OTHER", "other-1"],
  ["acme/deploy", "DEPLOY_KEY", "deploy-1"],
  ["webapp/staging", "TWILIO_SID", "sid-s"],
  ["webapp/staging", "TWILIO_TOKEN", "token-s"],
  ["webapp/staging", "GRAPH_CLIENT_SECRET", "graph-s"],
  ["webapp/staging", "DB_URL", "db-s"],
  ["webapp/staging", "STRIPE_KEY", "stripe-s"],
  ["webapp/production", "DEPLOY_KEY", "deploy-p"],
  // Also in webapp/staging, where Amp's test principal is granted it.
  ["webapp/production", "TWILIO_SID", "sid-p"],
  ["webapp/production", "STRIPE_KEY", "stripe-p"],
] as const

await Effect.runPromise(
  Effect.forEach(SEEDS, ([bundle, name, value]) => {
    const environment_id = TEST_ACCESS.environments[bundle].id
    return Effect.andThen(
      recordEnvironment(environment_id, bundle),
      setSecret({ bundle, environment_id, name, value, actor: "seed" }),
    )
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
    const error = yield* Effect.flip(
      exchange({ token, environment: "acme/sync", audience: AUDIENCE }),
    )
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
          environment: "acme/sync",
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
    "accepts an ML-DSA-65 token from a key the issuer publishes, as for RS256",
    () =>
      Effect.gen(function* () {
        const claims = validClaims(yield* Clock.currentTimeMillis)
        const token = yield* Effect.promise(() => sign(claims, { key: "pq" }))
        expect(JSON.parse(atob(token.split(".")[0]))).toMatchObject({ alg: "ML-DSA-65" })
        const result = yield* exchange({ token, environment: "acme/sync", audience: AUDIENCE })
        expect(result.secrets).toEqual({ EMDASH_TOKEN: "emdash-1", OTHER: "other-1" })
      }),
    layer,
  )

  effect(
    "accepts a token that expired within the 60 second clock skew",
    () =>
      Effect.gen(function* () {
        const token = yield* mint()
        yield* TestClock.adjust(Duration.seconds(60 + 50))
        yield* exchange({ token, environment: "acme/sync", audience: AUDIENCE })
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
          environment: "acme/sync",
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
    "ES256 from a key the issuer publishes",
    () =>
      Effect.gen(function* () {
        const claims = validClaims(yield* Clock.currentTimeMillis)
        yield* expectRefused(
          yield* Effect.promise(() => sign(claims, { key: "es" })),
          "alg_not_allowed",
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
        yield* exchange({ token, environment: "acme/sync", audience: AUDIENCE })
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
            exchange({ token: yield* mint(), environment: bundle, audience: AUDIENCE }),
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
          exchange({ token, environment: "acme/deploy", audience: AUDIENCE }),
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
            exchange({ token: yield* mint(), environment: "acme/sync", audience: AUDIENCE }),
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
        yield* exchange({ token, environment: "acme/sync", audience: AUDIENCE })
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
        const attempt = Effect.exit(
          exchange({ token, environment: "acme/sync", audience: AUDIENCE }),
        )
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
      const error = yield* Effect.flip(exchange({ token, environment: bundle, audience: AUDIENCE }))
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
        const result = yield* exchange({ token, environment: "acme/deploy", audience: AUDIENCE })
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
        const githubShaped = TEST_ACCESS.grants["gh-deploy"].principal.claims
        yield* refusedFor(
          "acme/deploy",
          yield* mint(githubShaped),
          "policy_mismatch",
          "policy_mismatch:issuer",
        )
        const ampShaped = TEST_ACCESS.grants["amp-sync"].principal.claims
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
        yield* exchange({ token: amp, environment: "acme/sync", audience: AUDIENCE })
        yield* exchange({ token: github, environment: "acme/deploy", audience: AUDIENCE })
        // Unprefixed, so a Worker rolled back to v0.2.3 still refuses a replay.
        expect(yield* usedJti(jti)).toEqual({ hit: 1 })
        yield* refusedFor("acme/deploy", github, "replayed_jti", "replayed_jti")
      }),
    layer,
  )
})

describe("grants", () => {
  const ask = (environment: string, names?: ReadonlyArray<string>, token?: Effect.Effect<string>) =>
    Effect.gen(function* () {
      return yield* exchange({
        token: yield* token ?? mint(),
        environment,
        names,
        audience: AUDIENCE,
      })
    })
  const lastExchange = () =>
    Effect.promise(() =>
      db
        .prepare(
          "select outcome, names, environment_id, issuer, grant_ids from audit order by id desc limit 1",
        )
        .first<Record<string, string | null>>(),
    )
  const refused = (
    outcome: string,
    environment: string,
    names?: ReadonlyArray<string>,
    token?: Effect.Effect<string>,
  ) =>
    Effect.gen(function* () {
      const before = yield* auditCount()
      const error = yield* Effect.flip(ask(environment, names, token))
      expect(error).toMatchObject({ _tag: "Refused" })
      expect(yield* auditCount()).toBe(before + 1)
      // A refusal records the names asked for, and no grant.
      expect(yield* lastExchange()).toMatchObject({
        outcome,
        names: JSON.stringify(names ?? []),
        grant_ids: null,
      })
    })
  const mintGitHub = (overrides: Record<string, unknown> = {}) =>
    Effect.gen(function* () {
      const claims = { ...githubClaims(yield* Clock.currentTimeMillis), ...overrides }
      return yield* Effect.promise(() => sign(claims))
    })

  effect(
    "returns only the names asked for, recording the environment, issuer and grant",
    () =>
      Effect.gen(function* () {
        const result = yield* ask("webapp/staging", ["TWILIO_TOKEN", "TWILIO_SID"])
        expect(result.secrets).toEqual({ TWILIO_SID: "sid-s", TWILIO_TOKEN: "token-s" })
        expect(yield* lastExchange()).toMatchObject({
          outcome: "ok",
          names: '["TWILIO_SID","TWILIO_TOKEN"]',
          environment_id: "env_webappstaging1",
          issuer: "amp",
          grant_ids: '["amp-dev-twilio"]',
        })
      }),
    layer,
  )

  effect(
    "adds up separate grants, recording each one used",
    () =>
      Effect.gen(function* () {
        const result = yield* ask("webapp/staging", ["TWILIO_SID", "GRAPH_CLIENT_SECRET"])
        expect(Object.keys(result.secrets).sort()).toEqual(["GRAPH_CLIENT_SECRET", "TWILIO_SID"])
        expect(yield* lastExchange()).toMatchObject({
          grant_ids: '["amp-dev-twilio","amp-dev-graph"]',
        })
      }),
    layer,
  )

  effect(
    "refuses the whole request when one name is not granted",
    () => refused("name_not_granted:STRIPE_KEY", "webapp/staging", ["TWILIO_SID", "STRIPE_KEY"]),
    layer,
  )

  effect(
    "never widens narrowed grants to the whole environment",
    () => refused("names_required", "webapp/staging"),
    layer,
  )

  effect(
    "a narrowed grant never takes away an environment-wide one",
    () =>
      Effect.gen(function* () {
        const principal = TEST_ACCESS.grants["amp-sync"].principal
        const narrow = { ...TEST_ACCESS.grants["amp-dev-twilio"], id: "narrow" }
        const { names: _, ...wide } = { ...narrow, id: "wide" }
        const claims = { ...principal.claims, issuer: principal.issuer } as unknown as Claims
        const allowed = (names?: ReadonlyArray<string>) =>
          allowedBy([narrow, wide], "webapp/staging", claims, names, TEST_START)
        expect(yield* allowed()).toEqual(["wide"])
        expect(yield* allowed(["TWILIO_SID", "DB_URL"])).toEqual(["narrow", "wide"])
      }),
    Layer.empty,
  )

  effect(
    "refuses a granted name with no secret, before decrypting anything",
    () =>
      Effect.gen(function* () {
        // A ciphertext that cannot decrypt: if anything were decrypted first,
        // this would fail as DecryptFailed instead of a refusal.
        const corrupt = (iv: Uint8Array) =>
          Effect.promise(() =>
            db
              .prepare(
                "update secrets set iv = ? where environment_id = 'env_webappstaging1' and name = 'TWILIO_SID'",
              )
              .bind(iv)
              .run(),
          )
        const saved = yield* Effect.promise(() =>
          db
            .prepare(
              "select iv from secrets where environment_id = 'env_webappstaging1' and name = 'TWILIO_SID'",
            )
            .first<{ iv: ArrayBuffer }>(),
        )
        yield* corrupt(new Uint8Array(12))
        yield* refused("name_missing:TWILIO_FROM", "webapp/staging", [
          "TWILIO_SID",
          "TWILIO_FROM",
        ]).pipe(Effect.ensuring(corrupt(new Uint8Array(saved!.iv))))
      }),
    layer,
  )

  effect(
    "an expired grant admits nothing, and a live one is unaffected by it",
    () =>
      Effect.gen(function* () {
        yield* refused("name_not_granted:DB_URL", "webapp/staging", ["DB_URL"])
        yield* ask("webapp/staging", ["TWILIO_SID"])
      }),
    layer,
  )

  effect(
    "a grant admits until the instant it expires, and nothing from then",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(GRAPH_EXPIRES) - 1000)
        yield* ask("webapp/staging", ["GRAPH_CLIENT_SECRET"])
        yield* TestClock.setTime(Date.parse(GRAPH_EXPIRES))
        yield* refused("name_not_granted:GRAPH_CLIENT_SECRET", "webapp/staging", [
          "GRAPH_CLIENT_SECRET",
        ])
      }),
    layer,
  )

  effect(
    "an environment-wide grant returns every secret, or only those named",
    () =>
      Effect.gen(function* () {
        const all = yield* ask("webapp/staging", undefined, mintGitHub())
        expect(Object.keys(all.secrets)).toEqual([
          "DB_URL",
          "GRAPH_CLIENT_SECRET",
          "STRIPE_KEY",
          "TWILIO_SID",
          "TWILIO_TOKEN",
        ])
        const some = yield* ask("webapp/staging", ["STRIPE_KEY"], mintGitHub())
        expect(some.secrets).toEqual({ STRIPE_KEY: "stripe-s" })
        expect(yield* lastExchange()).toMatchObject({
          issuer: "github-actions",
          grant_ids: '["gh-webapp-staging"]',
        })
      }),
    layer,
  )

  effect(
    "production: only its own principal, only its granted names",
    () =>
      Effect.gen(function* () {
        const prod = () => mintGitHub({ environment: "production" })
        const result = yield* ask("webapp/production", ["DEPLOY_KEY"], prod())
        expect(result.secrets).toEqual({ DEPLOY_KEY: "deploy-p" })
        yield* refused("names_required", "webapp/production", undefined, prod())
        yield* refused("name_not_granted:STRIPE_KEY", "webapp/production", ["STRIPE_KEY"], prod())
        // The staging job matches neither production grant.
        yield* refused("policy_mismatch", "webapp/production", ["DEPLOY_KEY"], mintGitHub())
        // Amp's only production grant has expired.
        yield* refused("grant_expired:amp-prod-incident", "webapp/production", ["DEPLOY_KEY"])
      }),
    layer,
  )

  effect(
    "a grant to one environment never reaches another",
    () =>
      Effect.gen(function* () {
        // Amp may fetch TWILIO_SID from staging; production's TWILIO_SID is
        // another secret, and Amp's only production grant has expired.
        yield* refused("grant_expired:amp-prod-incident", "webapp/production", ["TWILIO_SID"])
        // The staging job may fetch all of staging, and nothing of production.
        yield* refused("policy_mismatch", "webapp/production", undefined, mintGitHub())
        // A staging fetch returns staging's value, never production's.
        const staging = yield* ask("webapp/staging", ["TWILIO_SID"])
        expect(staging.secrets).toEqual({ TWILIO_SID: "sid-s" })
      }),
    layer,
  )

  effect(
    "an environment no grant names is refused",
    () => refused("no_grant", "webapp/preview"),
    layer,
  )

  effect(
    "names narrow an environment-wide grant, and one with no secret is refused",
    () =>
      Effect.gen(function* () {
        const result = yield* ask("acme/sync", ["OTHER"])
        expect(result.secrets).toEqual({ OTHER: "other-1" })
        expect(yield* lastExchange()).toMatchObject({
          environment_id: "env_acmesync",
          grant_ids: '["amp-sync"]',
        })
        yield* refused("name_missing:NOPE", "acme/sync", ["OTHER", "NOPE"])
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
          exchange({ token: yield* mint(), environment: "acme/sync", audience: AUDIENCE }),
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
                 (select iv, ciphertext from secrets where environment_id = 'env_acmesync' and name = ?)
               where environment_id = 'env_acmesync' and name = ?`,
            )
            .bind(from, to)
            .run(),
        )
      const saved = yield* Effect.promise(() =>
        db.prepare("select iv, ciphertext from secrets where name = 'OTHER'").first(),
      )
      yield* copy("EMDASH_TOKEN", "OTHER")
      const error = yield* Effect.flip(
        exchange({ token: yield* mint(), environment: "acme/sync", audience: AUDIENCE }),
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
