import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose"
import { Layer } from "effect"
import type { Policies } from "../src/config"
import { AMP_ISSUER, Jwks } from "../src/token"

// A stand-in for Amp's workload identity issuer. Tokens are real RS256 JWTs;
// the broker verifies them against this issuer's local JWKS.
export const AUDIENCE = "urn:portona:test"

const issuerKey = await generateKeyPair("RS256")
const otherKey = await generateKeyPair("RS256")
export const jwk = { ...(await exportJWK(issuerKey.publicKey)), kid: "issuer", alg: "RS256" }

export const TestJwks = Layer.succeed(Jwks, createLocalJWKSet({ keys: [jwk] }))

// The policies the tests run against, as a deployment would configure them.
export const TEST_POLICIES = {
  "acme/sync": {
    issuer: "amp",
    claims: { user_id: "user_test", project_id: "project-test", token_use: "exchanged" },
  },
} satisfies Policies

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
