import { Effect } from "effect"
import { decrypt, type DecryptFailed } from "./crypto"
import { mismatchedClaim, Policies, policyFor } from "./policies"
import { isUnsigned, outcomeOf, Refused, type JwksUnavailable } from "./refusal"
import { claimJti, loadBundle, writeAudit } from "./store"
import { CLOCK_SKEW_SECONDS, replayKey, verifyToken, type Claims } from "./token"

type ExchangeInput = {
  readonly token: string
  readonly bundle: string
  readonly audience: string
}

export type ExchangeResult = {
  readonly secrets: Readonly<Record<string, string>>
  readonly expiresAt: string
}

const audit = (
  input: ExchangeInput,
  claims: Claims | undefined,
  outcome: string,
  names: ReadonlyArray<string> = [],
) =>
  writeAudit({
    actor: claims?.sub ?? "unverified",
    thread_id: claims?.thread_id,
    jti: claims && replayKey(claims),
    action: "exchange",
    bundle: input.bundle,
    names,
    outcome,
  })

const auditFailure =
  (input: ExchangeInput, claims?: Claims) => (error: Refused | DecryptFailed | JwksUnavailable) =>
    audit(input, claims, error._tag === "Refused" ? outcomeOf(error) : `error:${error._tag}`)

// Before a token's signature verifies, a failure is only logged: anyone can
// send such requests (see isUnsigned).
const logUnverified = (input: ExchangeInput) => (error: Refused | JwksUnavailable) =>
  error._tag === "Refused" && !isUnsigned(error)
    ? auditFailure(input)(error)
    : Effect.sync(() =>
        console.warn(
          "exchange refused",
          error._tag === "Refused" ? outcomeOf(error) : `error:${error._tag}`,
          input.bundle,
        ),
      )

// Trades a workload token for a bundle's secrets. Every attempt with a token
// the issuer signed writes one audit row; a refusal records why, and the
// caller only learns that it was refused. An unknown bundle is refused like
// any other, so responses do not reveal which bundles exist.
export const exchange = Effect.fn("exchange")(function* (input: ExchangeInput) {
  const claims = yield* verifyToken(input.token, input.audience).pipe(
    Effect.tapError(logUnverified(input)),
  )
  return yield* grant(input, claims).pipe(Effect.tapError(auditFailure(input, claims)))
})

const grant = Effect.fnUntraced(function* (input: ExchangeInput, claims: Claims) {
  // Every verified token is single-use, whether or not its policy matches. The
  // jti is kept for as long as verification would still accept the token.
  yield* claimJti(replayKey(claims), claims.exp + CLOCK_SKEW_SECONDS)

  const policy = policyFor(yield* Policies, input.bundle)
  if (!policy) return yield* new Refused({ reason: "unknown_bundle" })
  const mismatch = mismatchedClaim(policy, claims)
  if (mismatch) return yield* new Refused({ reason: "policy_mismatch", detail: mismatch })

  const secrets: Record<string, string> = {}
  for (const row of yield* loadBundle(input.bundle)) {
    secrets[row.name] = yield* decrypt(row, row)
  }
  yield* audit(input, claims, "ok", Object.keys(secrets))
  return { secrets, expiresAt: new Date(claims.exp * 1000).toISOString() } satisfies ExchangeResult
})
