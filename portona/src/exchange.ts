import { Clock, Effect } from "effect"
import type { DataKeyUnavailable, DecryptFailed } from "./crypto"
import { recordEnvironment } from "./ledger"
import { Access, allowedBy, environmentFor } from "./policies"
import { isUnsigned, outcomeOf, Refused, type JwksUnavailable } from "./refusal"
import { claimJti, decryptor, loadSecrets, writeAudit } from "./store"
import { CLOCK_SKEW_SECONDS, replayKey, verifyToken, type Claims } from "./token"

type ExchangeInput = {
  readonly token: string
  readonly environment: string
  // Deduplicated. Undefined asks for every secret in the environment.
  readonly names?: ReadonlyArray<string> | undefined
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
  names: ReadonlyArray<string>,
  grantIds?: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const access = yield* Access
    yield* writeAudit({
      actor: claims?.sub ?? "unverified",
      thread_id: claims?.thread_id,
      jti: claims && replayKey(claims),
      action: "exchange",
      bundle: input.environment,
      names,
      outcome,
      environment_id: environmentFor(access, input.environment)?.id,
      issuer: claims?.issuer,
      grant_ids: grantIds,
    })
  })

// A refusal records the names asked for, so the log shows what was refused.
const auditFailure =
  (input: ExchangeInput, claims?: Claims) =>
  (error: Refused | DecryptFailed | DataKeyUnavailable | JwksUnavailable) =>
    audit(
      input,
      claims,
      error._tag === "Refused" ? outcomeOf(error) : `error:${error._tag}`,
      input.names ?? [],
    )

// Before a token's signature verifies, a failure is only logged: anyone can
// send such requests (see isUnsigned).
const logUnverified = (input: ExchangeInput) => (error: Refused | JwksUnavailable) =>
  error._tag === "Refused" && !isUnsigned(error)
    ? auditFailure(input)(error)
    : Effect.sync(() =>
        console.warn(
          "exchange refused",
          error._tag === "Refused" ? outcomeOf(error) : `error:${error._tag}`,
          input.environment,
        ),
      )

// Trades a workload token for an environment's secrets: the names asked for,
// or all of them. Every attempt with a token the issuer signed writes one
// audit row; a refusal records why, and the caller only learns that it was
// refused. An unknown environment is refused like any other, so responses do
// not reveal which environments or names exist.
export const exchange = Effect.fn("exchange")(function* (input: ExchangeInput) {
  const claims = yield* verifyToken(input.token, input.audience).pipe(
    Effect.tapError(logUnverified(input)),
  )
  return yield* grant(input, claims).pipe(Effect.tapError(auditFailure(input, claims)))
})

const grant = Effect.fnUntraced(function* (input: ExchangeInput, claims: Claims) {
  // Every verified token is single-use, whether or not a grant matches. The
  // jti is kept for as long as verification would still accept the token.
  yield* claimJti(replayKey(claims), claims.exp + CLOCK_SKEW_SECONDS)

  const access = yield* Access
  const environment = environmentFor(access, input.environment)
  if (!environment) return yield* new Refused({ reason: "unknown_bundle" })
  const grantIds = yield* allowedBy(
    access.grants,
    input.environment,
    claims,
    input.names,
    yield* Clock.currentTimeMillis,
  )
  // The environment must match the ledger, or the secrets stored under its
  // ID may belong to another environment.
  const conflict = yield* recordEnvironment(environment.id, input.environment)
  if (conflict) {
    return yield* new Refused({ reason: "environment_mismatch", detail: conflict.kind })
  }

  // Every name asked for must exist before anything is decrypted.
  const rows = yield* loadSecrets(environment.id, input.environment, input.names)
  const missing = input.names?.find((name) => !rows.some((row) => row.name === name))
  if (missing) return yield* new Refused({ reason: "name_missing", detail: missing })

  const secrets: Record<string, string> = {}
  const read = decryptor()
  for (const row of rows) {
    secrets[row.name] = yield* read(row)
  }
  yield* audit(input, claims, "ok", Object.keys(secrets), grantIds)
  return { secrets, expiresAt: new Date(claims.exp * 1000).toISOString() } satisfies ExchangeResult
})
