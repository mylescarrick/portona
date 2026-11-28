import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose"
import { Layer } from "effect"
import { AMP_ISSUER, Jwks } from "../src/token"

// A stand-in for Amp's workload identity issuer. Tokens are real RS256 JWTs;
// the broker verifies them against this issuer's local JWKS.
export const AUDIENCE = "urn:portona:test"

const issuerKey = await generateKeyPair("RS256")
const otherKey = await generateKeyPair("RS256")
const jwk = { ...(await exportJWK(issuerKey.publicKey)), kid: "issuer", alg: "RS256" }

export const TestJwks = Layer.succeed(Jwks, createLocalJWKSet({ keys: [jwk] }))

// Claims of a token the outlearn-sync policy accepts, minted at `nowMs`.
export const validClaims = (nowMs: number): JWTPayload & Record<string, unknown> => {
  const now = Math.floor(nowMs / 1000)
  return {
    iss: AMP_ISSUER,
    aud: AUDIENCE,
    sub: "user:user_01JX3S933FGJBRB2AJBAHFQ0DM:project:15142db5-3cd4-4b9b-9d5b-feb53660f3ec",
    user_id: "user_01JX3S933FGJBRB2AJBAHFQ0DM",
    project_id: "15142db5-3cd4-4b9b-9d5b-feb53660f3ec",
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
