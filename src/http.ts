import { Cause, Effect, Layer, Schema } from "effect"
import { BundleName, decodePolicies } from "./config"
import { importMasterKey, MasterKeys } from "./crypto"
import { exchange } from "./exchange"
import { Policies } from "./policies"
import { Db } from "./store"
import { AmpJwks, Jwks } from "./token"

export const MAX_BODY_BYTES = 1024

export const ExchangeRequest = Schema.Struct({ bundle: BundleName })

// What the Worker's bindings provide to the exchange. Policies that fail to
// validate fail every exchange closed, with a 500.
// BROKER_MASTER_KEY_PREVIOUS is set only while rotating the master key, so it
// is not declared in the config.
type PortonaEnv = Env & { readonly BROKER_MASTER_KEY_PREVIOUS?: string }

export const masterKeysFor = (env: PortonaEnv) =>
  Layer.effect(
    MasterKeys,
    Effect.gen(function* () {
      const current = yield* importMasterKey(env.BROKER_MASTER_KEY)
      const previous = env.BROKER_MASTER_KEY_PREVIOUS
        ? yield* importMasterKey(env.BROKER_MASTER_KEY_PREVIOUS)
        : undefined
      return { current, previous }
    }),
  )

export const servicesFor = (env: PortonaEnv) =>
  Layer.mergeAll(
    Layer.succeed(Db, env.DB),
    Layer.effect(Policies, decodePolicies(env.PORTONA_POLICIES)),
    masterKeysFor(env),
  )

export const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } })

// POST /v1/exchange. Cheap checks run before anything is written to D1, so
// requests without a bearer token or a well-formed body cost no audit row.
// Every refusal, including an unknown bundle, gets the same response; broker
// failures get a 5xx with no detail.
export const handleExchange = (
  request: Request,
  env: Env,
  jwks: Layer.Layer<Jwks> = AmpJwks,
): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown"
    const { success } = yield* Effect.promise(() => env.EXCHANGE_RATE_LIMIT.limit({ key: ip }))
    if (!success) return json(429, { error: "rate_limited" })

    const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]*)$/.exec(
      request.headers.get("authorization") ?? "",
    )?.[1]
    if (!token) return json(401, { error: "unauthorized" })

    if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
      return json(413, { error: "too_large" })
    }
    const text = yield* Effect.promise(() => request.text())
    if (text.length > MAX_BODY_BYTES) return json(413, { error: "too_large" })
    const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ExchangeRequest))(
      text,
    ).pipe(Effect.option)
    if (body._tag === "None") return json(400, { error: "bad_request" })

    const result = yield* exchange({
      token,
      bundle: body.value.bundle,
      audience: env.BROKER_AUDIENCE,
    }).pipe(Effect.provide(Layer.merge(servicesFor(env), jwks)))
    return json(200, result)
  }).pipe(
    Effect.catchTags({
      Refused: () => Effect.succeed(json(403, { error: "refused" })),
      JwksUnavailable: () => Effect.succeed(json(503, { error: "unavailable" })),
    }),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        // Errors here carry tags, bundle and secret names, never values.
        console.error("exchange failed", Cause.pretty(cause))
        return json(500, { error: "internal" })
      }),
    ),
  )
