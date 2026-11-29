import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose"
import { Layer } from "effect"
import type { Access, Policies } from "../src/config"
import { AMP_ISSUER, GITHUB_ISSUER, Jwks } from "../src/token"

// A stand-in for Amp's workload identity issuer. Tokens are real RS256 JWTs;
// the broker verifies them against this issuer's local JWKS.
export const AUDIENCE = "urn:portona:test"

const issuerKey = await generateKeyPair("RS256")
const otherKey = await generateKeyPair("RS256")
export const jwk = { ...(await exportJWK(issuerKey.publicKey)), kid: "issuer", alg: "RS256" }

// One local key set signs for every issuer; each token's iss says which it is.
const localJwks = createLocalJWKSet({ keys: [jwk] })
export const TestJwks = Layer.succeed(Jwks, () => localJwks)

// The policies the tests run against, as a deployment would configure them.
export const TEST_POLICIES = {
  "acme/sync": {
    issuer: "amp",
    claims: { user_id: "user_test", project_id: "project-test", token_use: "exchanged" },
  },
  "acme/deploy": {
    issuer: "github-actions",
    claims: {
      repository_owner_id: "1001",
      repository_id: "2002",
      ref: "refs/heads/main",
      environment: "staging",
      workflow_ref: "acme/webapp/.github/workflows/deploy.yml@refs/heads/main",
      event_name: "push",
    },
  },
} satisfies Policies

const ampTest = TEST_POLICIES["acme/sync"]
const githubStaging = TEST_POLICIES["acme/deploy"]

// Environments and grants the tests run against, alongside TEST_POLICIES.
// Amp's test principal holds two narrowed grants to webapp/staging, one
// expiring at GRAPH_EXPIRES, and an expired one; GitHub's holds the whole of
// webapp/staging.
export const GRAPH_EXPIRES = "2026-12-01T00:00:00Z"
export const TEST_ACCESS = {
  environments: {
    "webapp/staging": { id: "env_webappstaging1" },
    "webapp/production": { id: "env_webappprod1", protected: true },
    "webapp/preview": { id: "env_webapppreview1" },
  },
  grants: {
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

// Claims of a GitHub Actions token the acme/deploy policy accepts, shaped as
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

// Claims of a token the acme/sync policy accepts, minted at `nowMs`.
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

export const sign = (
  claims: JWTPayload,
  { key = "issuer", kid = "issuer" }: { key?: "issuer" | "other"; kid?: string } = {},
) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid })
    .sign((key === "issuer" ? issuerKey : otherKey).privateKey)

export const signHs256 = (claims: JWTPayload) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256", kid: "issuer" })
    .sign(crypto.getRandomValues(new Uint8Array(32)))

export const unsigned = (claims: JWTPayload) => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return `${part({ alg: "none", kid: "issuer" })}.${part(claims)}.`
}
