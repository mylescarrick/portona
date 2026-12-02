import { Clock, Effect } from "effect"
import { decrypt, decryptWithDataKey, unwrapDataKey, Wrapping, type DecryptFailed } from "./crypto"
import { recordEnvironment } from "./ledger"
import { Access, allowedBy, environmentFor } from "./policies"
import { isUnsigned, outcomeOf, Refused, type JwksUnavailable } from "./refusal"
import { claimJti, loadBundle, writeAudit, type DataKeyedCopy, type SecretRow } from "./store"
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
      environment_id: environmentFor(access, input.environment)?.id ?? undefined,
      issuer: claims?.issuer,
      grant_ids: grantIds,
    })
  })

// A refusal records the names asked for, so the log shows what was refused.
const auditFailure =
  (input: ExchangeInput, claims?: Claims) => (error: Refused | DecryptFailed | JwksUnavailable) =>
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
  // An environment with an ID must match the ledger, or the secrets stored
  // under its name may belong to another environment.
  if (environment.id) {
    const conflict = yield* recordEnvironment(environment.id, input.environment)
    if (conflict) {
      return yield* new Refused({ reason: "environment_mismatch", detail: conflict.kind })
    }
  }

  // Every name asked for must exist before anything is decrypted.
  const rows = yield* loadBundle(input.environment, input.names, environment.id ?? undefined)
  const missing = input.names?.find((name) => !rows.some((row) => row.name === name))
  if (missing) return yield* new Refused({ reason: "name_missing", detail: missing })

  const secrets: Record<string, string> = {}
  const read = dataKeyedReader()
  for (const row of rows) {
    secrets[row.name] = yield* read(row)
  }
  yield* audit(input, claims, "ok", Object.keys(secrets), grantIds)
  return { secrets, expiresAt: new Date(claims.exp * 1000).toISOString() } satisfies ExchangeResult
})

// M3 phase 3: once an environment's reads have switched, a value comes from
// its data-keyed copy, which loadBundle returns only while it is a copy of the
// legacy row being read. Without the wrapping key, or if the copy or its data
// key fails to decrypt, the legacy row is read instead: until the cutover it
// is complete and current, so a problem with the copies can't stop exchanges.
const dataKeyedReader = () => {
  const keys = new Map<number, CryptoKey>()
  const fromCopy = (row: SecretRow, copy: DataKeyedCopy, wrapping: Wrapping["Service"]) =>
    Effect.gen(function* () {
      let key = keys.get(copy.data_key_version)
      if (!key) {
        key = yield* unwrapDataKey(copy.environment_id, copy.data_key_version, copy.key).pipe(
          Effect.provideService(Wrapping, wrapping),
        )
        keys.set(copy.data_key_version, key)
      }
      return yield* decryptWithDataKey(
        key,
        { environment_id: copy.environment_id, name: row.name, version: row.version },
        copy,
      )
    })
  return (row: SecretRow & { readonly copy?: DataKeyedCopy | undefined }) =>
    Effect.gen(function* () {
      const wrapping = yield* Effect.serviceOption(Wrapping)
      if (!row.copy || wrapping._tag === "None") return yield* decrypt(row, row)
      return yield* fromCopy(row, row.copy, wrapping.value).pipe(
        Effect.catchCause(() =>
          Effect.andThen(
            Effect.sync(() =>
              console.error("data-keyed read failed; read the legacy row", row.bundle, row.name),
            ),
            decrypt(row, row),
          ),
        ),
      )
    })
}
