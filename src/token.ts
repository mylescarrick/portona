import { Clock, Context, Effect, Layer, Schema } from "effect"
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose"
import { JwksUnavailable, Refused } from "./refusal"

export const AMP_ISSUER = "https://ampcode.com/api/workload-identity"
const AMP_JWKS_URL = "https://ampcode.com/api/workload-identity/jwks.json"
// Tokens stay acceptable this long after `exp`, so a used jti must be kept
// at least this long after `exp` too.
export const CLOCK_SKEW_SECONDS = 60
const MAX_LIFETIME_SECONDS = 60 * 60

// Verified claims of an Amp workload identity token.
export const AmpClaims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String,
  jti: Schema.NonEmptyString,
  iat: Schema.Number,
  exp: Schema.Number,
  user_id: Schema.optional(Schema.String),
  project_id: Schema.optional(Schema.String),
  token_use: Schema.optional(Schema.String),
  thread_id: Schema.optional(Schema.String),
})
export type AmpClaims = typeof AmpClaims.Type

// The keys that sign Amp tokens. Production fetches Amp's JWKS; tests supply
// a local key set.
export class Jwks extends Context.Service<Jwks, JWTVerifyGetKey>()("portona/Jwks") {}

const ampJwks = createRemoteJWKSet(new URL(AMP_JWKS_URL))
export const AmpJwks = Layer.succeed(Jwks, ampJwks)

export const verifyToken = Effect.fnUntraced(function* (token: string, audience: string) {
  const getKey = yield* Jwks
  const now = yield* Clock.currentTimeMillis
  const { payload } = yield* Effect.tryPromise({
    try: () =>
      jwtVerify(token, getKey, {
        algorithms: ["RS256"],
        issuer: AMP_ISSUER,
        audience,
        clockTolerance: CLOCK_SKEW_SECONDS,
        maxTokenAge: MAX_LIFETIME_SECONDS,
        requiredClaims: ["iat", "exp", "jti", "sub"],
        currentDate: new Date(now),
      }),
    catch: refusalFor,
  })
  const claims = yield* Schema.decodeUnknownEffect(AmpClaims)(payload).pipe(
    Effect.mapError(() => new Refused({ reason: "missing_claim" })),
  )
  if (claims.exp - claims.iat > MAX_LIFETIME_SECONDS) {
    return yield* new Refused({ reason: "lifetime_too_long" })
  }
  return claims
})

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
