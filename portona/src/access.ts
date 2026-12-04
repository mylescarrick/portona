import { Clock, Context, Effect, Layer, Schema } from "effect"
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose"
import type { AdminConfig } from "./config"
import { JwksUnavailable } from "./refusal"
import { CLOCK_SKEW_SECONDS, isJwksOutage, SIGNATURE_ALGORITHMS } from "./token"

// The keys that sign a Cloudflare Access team's tokens, by team domain.
// Production fetches the team's certs; tests supply a local key set.
export class AccessJwks extends Context.Service<
  AccessJwks,
  (teamDomain: string) => JWTVerifyGetKey
>()("portona/AccessJwks") {}

const remote = new Map<string, JWTVerifyGetKey>()
export const RemoteAccessJwks = Layer.succeed(AccessJwks, (teamDomain) => {
  let jwks = remote.get(teamDomain)
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`))
    remote.set(teamDomain, jwks)
  }
  return jwks
})

export class AdminDenied extends Schema.TaggedError<AdminDenied>()("AdminDenied", {
  reason: Schema.Literals(["no_token", "invalid_token", "not_allowed"]),
}) {}

// Verifies the Access token on an admin request and returns the admin's
// email. Access adds the token to every request it lets through; a request
// without one did not come through Access.
export const verifyAdmin = Effect.fnUntraced(function* (request: Request, config: AdminConfig) {
  const token = request.headers.get("cf-access-jwt-assertion")
  if (!token) return yield* new AdminDenied({ reason: "no_token" })
  const getKey = (yield* AccessJwks)(config.teamDomain)
  const now = yield* Clock.currentTimeMillis
  const { payload } = yield* Effect.tryPromise({
    try: () =>
      jwtVerify(token, getKey, {
        algorithms: SIGNATURE_ALGORITHMS,
        issuer: config.teamDomain,
        audience: config.audience,
        clockTolerance: CLOCK_SKEW_SECONDS,
        requiredClaims: ["exp", "email"],
        currentDate: new Date(now),
      }),
    catch: (error) =>
      isJwksOutage(error)
        ? new JwksUnavailable({ message: String(error) })
        : new AdminDenied({ reason: "invalid_token" }),
  })
  const email = typeof payload.email === "string" ? payload.email.toLowerCase() : ""
  if (!config.emails.includes(email)) return yield* new AdminDenied({ reason: "not_allowed" })
  return email
})
