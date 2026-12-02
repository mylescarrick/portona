import { Cause, Effect, Layer, Schema } from "effect"
import { BundleName, SecretName } from "./config"
import { importMasterKey, importWrappingKey, MasterKeys, Wrapping } from "./crypto"
import { exchange } from "./exchange"
import { Access, loadAccess } from "./policies"
import { Db } from "./store"
import { Jwks, RemoteJwks } from "./token"

// 64 names of the longest allowed length fit.
export const MAX_BODY_BYTES = 16 * 1024
export const MAX_NAMES = 64

// `environment` names what to fetch; `bundle` is its older name, and a
// request sends exactly one. With `names`, only those secrets are fetched.
export const ExchangeRequest = Schema.Struct({
  environment: Schema.optionalKey(BundleName),
  bundle: Schema.optionalKey(BundleName),
  names: Schema.optionalKey(
    Schema.Array(SecretName).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_NAMES)),
  ),
}).check(
  Schema.makeFilter((body) => (body.environment === undefined) !== (body.bundle === undefined), {
    expected: "exactly one of environment and bundle",
  }),
)

// What the Worker's bindings provide to the exchange. Access configuration
// that fails to validate fails every exchange closed, with a 500.
// BROKER_MASTER_KEY_PREVIOUS is set only while rotating the master key, and
// PORTONA_MAINTENANCE only while recovering, so neither is declared in the
// config.
// PORTONA_POLICIES and PORTONA_ACCESS are each optional: a deployment may
// use either or both. PORTONA_WRAPPING_KEY is set by `portona-keys init`,
// outside the config, like the master keys.
export type PortonaEnv = Omit<Env, "PORTONA_POLICIES" | "PORTONA_ACCESS"> & {
  readonly PORTONA_POLICIES?: unknown
  readonly PORTONA_ACCESS?: unknown
  readonly BROKER_MASTER_KEY_PREVIOUS?: string
  readonly PORTONA_WRAPPING_KEY?: string
  readonly PORTONA_MAINTENANCE?: string
}

// With PORTONA_MAINTENANCE set to "on", the Worker refuses exchanges and admin
// changes, and writes nothing to D1 for them. It is a binding, not a database
// row, so restoring or rolling back the database cannot switch it off.
export const inMaintenance = (env: PortonaEnv) => env.PORTONA_MAINTENANCE === "on"

// Reads a request body of at most `max` bytes, counting bytes as they arrive
// rather than buffering first. Returns undefined for a longer body.
export const readCapped = (request: Request, max: number) =>
  Effect.promise(async (): Promise<string | undefined> => {
    if (Number(request.headers.get("content-length") ?? 0) > max) return undefined
    if (!request.body) return ""
    const reader = (request.body as ReadableStream<Uint8Array>).getReader()
    const chunks: Array<Uint8Array> = []
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) {
        await reader.cancel()
        return undefined
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new TextDecoder().decode(bytes)
  })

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

// The wrapping key, for admin writes and the backfill.
export const wrappingFor = (env: PortonaEnv) =>
  env.PORTONA_WRAPPING_KEY
    ? Layer.effect(
        Wrapping,
        Effect.gen(function* () {
          if (!env.BROKER_AUDIENCE)
            return yield* Effect.die(new Error("BROKER_AUDIENCE is not set"))
          const key = yield* importWrappingKey(env.PORTONA_WRAPPING_KEY!)
          return { ...key, audience: env.BROKER_AUDIENCE }
        }),
      )
    : Layer.empty

// For exchanges, the wrapping key if it loads, or none: they then read legacy
// rows, so a wrapping key problem can't stop them.
const optionalWrapping = (env: PortonaEnv) =>
  Layer.catchCause(wrappingFor(env), (cause) => {
    console.error("wrapping key unavailable; exchanges read legacy rows", Cause.pretty(cause))
    return Layer.empty
  })

export const servicesFor = (env: PortonaEnv) =>
  Layer.mergeAll(
    Layer.succeed(Db, env.DB),
    Layer.effect(Access, loadAccess(env.PORTONA_POLICIES, env.PORTONA_ACCESS)),
    masterKeysFor(env),
  )

export const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } })

// POST /v1/exchange. Cheap checks run before anything is written to D1, so
// requests without a bearer token or a well-formed body cost no audit row,
// and neither does a token whose signature fails (see src/exchange.ts).
// Every refusal, including an unknown environment or name, gets the same
// response; broker failures get a 5xx with no detail.
export const handleExchange = (
  request: Request,
  env: PortonaEnv,
  jwks: Layer.Layer<Jwks> = RemoteJwks,
): Effect.Effect<Response> =>
  Effect.gen(function* () {
    if (inMaintenance(env)) return json(503, { error: "unavailable" })
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown"
    const { success } = yield* Effect.promise(() => env.EXCHANGE_RATE_LIMIT.limit({ key: ip }))
    if (!success) return json(429, { error: "rate_limited" })

    const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]*)$/.exec(
      request.headers.get("authorization") ?? "",
    )?.[1]
    if (!token) return json(401, { error: "unauthorized" })

    const text = yield* readCapped(request, MAX_BODY_BYTES)
    if (text === undefined) return json(413, { error: "too_large" })
    const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ExchangeRequest))(
      text,
    ).pipe(Effect.option)
    if (body._tag === "None") return json(400, { error: "bad_request" })

    const { environment, bundle, names } = body.value
    const result = yield* exchange({
      token,
      environment: (environment ?? bundle)!,
      names: names && [...new Set(names)],
      audience: env.BROKER_AUDIENCE,
    }).pipe(
      Effect.provide(
        Layer.merge(optionalWrapping(env).pipe(Layer.provideMerge(servicesFor(env))), jwks),
      ),
    )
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
