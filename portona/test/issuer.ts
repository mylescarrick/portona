import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose"
import { Effect, Layer } from "effect"
import type { Access, Policy } from "../src/config"
import { importWrappingKey, Wrapping } from "../src/crypto"
import { recordEnvironment } from "../src/ledger"
import { Db, setSecret } from "../src/store"
import { AMP_ISSUER, GITHUB_ISSUER, Jwks } from "../src/token"

// A stand-in for Amp's workload identity issuer. Tokens are real JWTs, RS256
// unless a test picks another key; the broker verifies them against this
// issuer's local JWKS.
export const AUDIENCE = "urn:portona:test"

const issuerKey = await generateKeyPair("RS256")
const otherKey = await generateKeyPair("RS256")
// Post-quantum: an issuer that has added an ML-DSA key.
const pqKey = await generateKeyPair("ML-DSA-65")
// A key type Portona doesn't accept, though the key set holds it.
const esKey = await generateKeyPair("ES256")
export const jwk = { ...(await exportJWK(issuerKey.publicKey)), kid: "issuer", alg: "RS256" }

// One key set signs for every issuer; each token's iss says which it is.
export const jwks = {
  keys: [
    jwk,
    { ...(await exportJWK(pqKey.publicKey)), kid: "pq", alg: "ML-DSA-65" },
    { ...(await exportJWK(esKey.publicKey)), kid: "es", alg: "ES256" },
  ],
}
const localJwks = createLocalJWKSet(jwks)
export const TestJwks = Layer.succeed(Jwks, () => localJwks)

// The test environment's ID for a name: every environment a test writes to
// must be configured, or recorded in the ledger, under an ID.
export const envId = (name: string) => `env_${name.replace(/[^a-z0-9]/gi, "")}`

const ampTest = {
  issuer: "amp",
  claims: { user_id: "user_test", project_id: "project-test", token_use: "exchanged" },
} satisfies Policy
const githubStaging = {
  issuer: "github-actions",
  claims: {
    repository_owner_id: "1001",
    repository_id: "2002",
    ref: "refs/heads/main",
    environment: "staging",
    workflow_ref: "acme/webapp/.github/workflows/deploy.yml@refs/heads/main",
    event_name: "push",
  },
} satisfies Policy

// Environments and grants the tests run against. Amp's test principal holds
// the whole of acme/sync, two narrowed grants to webapp/staging, one expiring
// at GRAPH_EXPIRES, and an expired one; GitHub's holds the whole of
// acme/deploy and of webapp/staging.
export const GRAPH_EXPIRES = "2026-12-01T00:00:00Z"
export const TEST_ACCESS = {
  environments: {
    "acme/sync": { id: envId("acme/sync") },
    "acme/deploy": { id: envId("acme/deploy") },
    "webapp/staging": { id: "env_webappstaging1" },
    "webapp/production": { id: "env_webappprod1", protected: true },
    "webapp/preview": { id: "env_webapppreview1" },
  },
  grants: {
    "amp-sync": {
      environment: "acme/sync",
      principal: ampTest,
      permission: "fetch",
      note: "Syncs from orbs",
    },
    "gh-deploy": {
      environment: "acme/deploy",
      principal: githubStaging,
      permission: "fetch",
      note: "Deploys",
    },
    "amp-dev-twilio": {
      environment: "webapp/staging",
      principal: ampTest,
      permission: "fetch",
      // TWILIO_FROM is granted but has no secret.
      names: ["TWILIO_SID", "TWILIO_TOKEN", "TWILIO_FROM"],
      note: "Sends test SMS from orbs",
    },
    "amp-dev-graph": {
      environment: "webapp/staging",
      principal: ampTest,
      permission: "fetch",
      names: ["GRAPH_CLIENT_SECRET"],
      expires: GRAPH_EXPIRES,
      note: "Until Entra federation is set up",
    },
    "amp-dev-db": {
      environment: "webapp/staging",
      principal: ampTest,
      permission: "fetch",
      names: ["DB_URL"],
      expires: "2026-11-27T00:00:00Z",
      note: "Expired before the tests start",
    },
    "gh-webapp-staging": {
      environment: "webapp/staging",
      principal: githubStaging,
      permission: "fetch",
      note: "Deploys staging",
    },
    "gh-webapp-prod": {
      environment: "webapp/production",
      principal: {
        issuer: "github-actions",
        claims: { ...githubStaging.claims, environment: "production" },
      },
      permission: "fetch",
      names: ["DEPLOY_KEY"],
      note: "Deploys production",
    },
    "amp-prod-incident": {
      environment: "webapp/production",
      principal: ampTest,
      permission: "fetch",
      expires: "2026-11-27T00:00:00Z",
      note: "An incident that is over",
    },
  },
} satisfies Access

// Claims of a GitHub Actions token the gh-deploy grant accepts, shaped as
// GitHub mints them for a push to main in the staging environment.
export const githubClaims = (nowMs: number): JWTPayload & Record<string, unknown> => {
  const now = Math.floor(nowMs / 1000)
  const workflow = "acme/webapp/.github/workflows/deploy.yml@refs/heads/main"
  return {
    iss: GITHUB_ISSUER,
    aud: AUDIENCE,
    sub: "repo:acme/webapp:environment:staging",
    repository: "acme/webapp",
    repository_owner: "acme",
    repository_owner_id: "1001",
    repository_id: "2002",
    ref: "refs/heads/main",
    ref_type: "branch",
    environment: "staging",
    workflow_ref: workflow,
    job_workflow_ref: workflow,
    event_name: "push",
    run_id: "123456789",
    nbf: now - 5,
    iat: now,
    exp: now + 300,
    jti: crypto.randomUUID(),
  }
}

// Claims of a token the amp-sync grant accepts, minted at `nowMs`.
export const validClaims = (nowMs: number): JWTPayload & Record<string, unknown> => {
  const now = Math.floor(nowMs / 1000)
  return {
    iss: AMP_ISSUER,
    aud: AUDIENCE,
    sub: "user:user_test:project:project-test",
    user_id: "user_test",
    project_id: "project-test",
    token_use: "exchanged",
    thread_id: "T-test",
    iat: now,
    exp: now + 60,
    jti: crypto.randomUUID(),
  }
}

const KEYS = {
  issuer: { alg: "RS256", pair: issuerKey },
  other: { alg: "RS256", pair: otherKey },
  pq: { alg: "ML-DSA-65", pair: pqKey },
  es: { alg: "ES256", pair: esKey },
}
// Signs with the issuer's RS256 key, or another: "other" is RS256 but not in
// the key set; "pq" and "es" are, and their kid defaults to their own.
export const sign = (
  claims: JWTPayload,
  { key = "issuer", kid }: { key?: keyof typeof KEYS; kid?: string } = {},
) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: KEYS[key].alg, kid: kid ?? (key === "other" ? "issuer" : key) })
    .sign(KEYS[key].pair.privateKey)

export const signHs256 = (claims: JWTPayload) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", kid: "issuer" })
    .sign(crypto.getRandomValues(new Uint8Array(32)))

export const unsigned = (claims: JWTPayload) => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "none", kid: "issuer" })}.${part(claims)}.`
}

// Stores secrets as the admin pages would, under `wrappingKey` (base64) and
// BROKER_AUDIENCE `audience`, recording each environment in the ledger under
// its TEST_ACCESS ID first.
export const seed = (
  db: D1Database,
  wrappingKey: string,
  secrets: ReadonlyArray<readonly [keyof typeof TEST_ACCESS.environments, string, string]>,
  audience = AUDIENCE,
) =>
  Effect.runPromise(
    Effect.forEach(secrets, ([bundle, name, value]) => {
      const environment_id = TEST_ACCESS.environments[bundle].id
      return Effect.andThen(
        recordEnvironment(environment_id, bundle),
        setSecret({ bundle, environment_id, name, value, actor: "seed" }),
      )
    }).pipe(
      Effect.provide(
        Layer.merge(
          Layer.succeed(Db, db),
          Layer.effect(
            Wrapping,
            Effect.map(importWrappingKey(wrappingKey, audience), (current) => ({ current })),
          ),
        ),
      ),
    ),
  )
