import { Clock, Context, Effect, Layer, Schema } from "effect"
import { createRemoteJWKSet, decodeJwt, errors, jwtVerify, type JWTVerifyGetKey } from "jose"
import { JwksUnavailable, Refused } from "./refusal"

// The issuers Portona accepts, with fixed rules. A deployment can neither add
// an issuer nor loosen these: its policies only say which claims must match.
export const AMP_ISSUER = "https://ampcode.com/api/workload-identity"
export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com"
// The signature algorithms Portona verifies, for every issuer and for Access:
// RS256, which they all sign with today, and ML-DSA (FIPS 204), so an issuer
// that adds post-quantum keys to its JWKS is accepted without a release. A
// token's alg must also match its key's type, so listing ML-DSA accepts
// nothing until an issuer publishes an ML-DSA key. workerd verifies ML-DSA
// only with the webcrypto_modern_algorithms compatibility flag.
export const SIGNATURE_ALGORITHMS = ["RS256", "ML-DSA-44", "ML-DSA-65", "ML-DSA-87"]
export const ISSUERS = {
  amp: { iss: AMP_ISSUER, jwks: `${AMP_ISSUER}/jwks.json` },
  "github-actions": { iss: GITHUB_ISSUER, jwks: `${GITHUB_ISSUER}/.well-known/jwks` },
} as const
export type IssuerName = keyof typeof ISSUERS

// Tokens stay acceptable this long after `exp`, so a used jti must be kept
// at least this long after `exp` too.
export const CLOCK_SKEW_SECONDS = 60
// For every issuer, so recovery waits the same 61 minutes for all tokens.
const MAX_LIFETIME_SECONDS = 60 * 60

// Verified claims of a workload token. Issuer-specific claims, such as Amp's
// user_id or GitHub's repository_id, are compared by the bundle's policy.
export const TokenClaims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String,
  jti: Schema.NonEmptyString,
  iat: Schema.Number,
  exp: Schema.Number,
  thread_id: Schema.optional(Schema.String),
})
export type Claims = typeof TokenClaims.Type &
  Readonly<Record<string, unknown>> & { readonly issuer: IssuerName }

// The keys that sign each issuer's tokens. Production fetches each issuer's
// JWKS; tests supply a local key set.
export class Jwks extends Context.Service<Jwks, (issuer: IssuerName) => JWTVerifyGetKey>()(
  "portona/Jwks",
) {}

const remote = new Map<IssuerName, JWTVerifyGetKey>()
export const RemoteJwks = Layer.succeed(Jwks, (issuer) => {
  let jwks = remote.get(issuer)
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(ISSUERS[issuer].jwks))
    remote.set(issuer, jwks)
  }
  return jwks
})

// Which issuer a token claims to come from. Read before verifying only to
// choose the key set; the signature check then confirms it.
const claimedIssuer = (token: string) => {
  let iss: unknown
  try {
    iss = decodeJwt(token).iss
  } catch {
    return Effect.fail(new Refused({ reason: "malformed_token" }))
  }
  const issuer = (Object.keys(ISSUERS) as Array<IssuerName>).find((n) => ISSUERS[n].iss === iss)
  return issuer ? Effect.succeed(issuer) : Effect.fail(new Refused({ reason: "unknown_issuer" }))
}

export const verifyToken = Effect.fnUntraced(function* (token: string, audience: string) {
  const issuer = yield* claimedIssuer(token)
  const getKey = (yield* Jwks)(issuer)
  const now = yield* Clock.currentTimeMillis
  const { payload } = yield* Effect.tryPromise({
    try: () =>
      jwtVerify(token, getKey, {
        algorithms: SIGNATURE_ALGORITHMS,
        issuer: ISSUERS[issuer].iss,
        audience,
        clockTolerance: CLOCK_SKEW_SECONDS,
        maxTokenAge: MAX_LIFETIME_SECONDS,
        requiredClaims: ["iat", "exp", "jti", "sub"],
        currentDate: new Date(now),
      }),
    catch: refusalFor,
  })
  const claims = yield* Schema.decodeUnknownEffect(TokenClaims)(payload).pipe(
    Effect.mapError(() => new Refused({ reason: "missing_claim" })),
  )
  if (claims.exp - claims.iat > MAX_LIFETIME_SECONDS) {
    return yield* new Refused({ reason: "lifetime_too_long" })
  }
  // GitHub Actions tokens must say which workflow asked. A job in a reusable
  // workflow has a job_workflow_ref naming the called workflow, which a policy
  // pinning workflow_ref would not cover, so such jobs are refused.
  if (issuer === "github-actions") {
    for (const name of ["workflow_ref", "job_workflow_ref"]) {
      if (typeof payload[name] !== "string" || !payload[name]) {
        return yield* new Refused({ reason: "missing_claim", detail: name })
      }
    }
    if (payload.job_workflow_ref !== payload.workflow_ref) {
      return yield* new Refused({ reason: "invalid_claim", detail: "job_workflow_ref" })
    }
  }
  return { ...payload, ...claims, issuer } satisfies Claims
})

// The key a token's jti is recorded under. Amp's are stored as they are, as
// before other issuers existed, so a rollback keeps their replay protection;
// other issuers' are prefixed, so issuers cannot collide.
export const replayKey = (claims: Claims) =>
  claims.issuer === "amp" ? claims.jti : `${claims.issuer}:${claims.jti}`

// Maps a verification failure to the refusal it means. Failures to fetch or
// read the issuer's keys are not refusals of the token: they are the broker's
// own outage, and are recorded as such.
// jose throws its base JOSEError class only when the JWKS response is not a
// 200 or not JSON; every refusal of a token is a subclass.
export const isJwksOutage = (error: unknown) =>
  !(error instanceof errors.JOSEError) ||
  error.constructor === errors.JOSEError ||
  error instanceof errors.JWKSTimeout ||
  error instanceof errors.JWKSInvalid

const refusalFor = (error: unknown): Refused | JwksUnavailable => {
  if (isJwksOutage(error)) return new JwksUnavailable({ message: String(error) })
  if (error instanceof errors.JWTExpired) return new Refused({ reason: "expired" })
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === "iss") return new Refused({ reason: "wrong_iss" })
    if (error.claim === "aud") return new Refused({ reason: "wrong_aud" })
    if (error.reason === "missing") {
      return new Refused({ reason: "missing_claim", detail: error.claim })
    }
    if (error.reason === "check_failed" && (error.claim === "iat" || error.claim === "nbf")) {
      return new Refused({ reason: "not_yet_valid", detail: error.claim })
    }
    return new Refused({ reason: "invalid_claim", detail: error.claim })
  }
  if (error instanceof errors.JOSEAlgNotAllowed || error instanceof errors.JOSENotSupported) {
    return new Refused({ reason: "alg_not_allowed" })
  }
  if (error instanceof errors.JWKSNoMatchingKey) return new Refused({ reason: "unknown_key" })
  if (error instanceof errors.JWSSignatureVerificationFailed) {
    return new Refused({ reason: "bad_signature" })
  }
  return new Refused({ reason: "malformed_token" })
}
