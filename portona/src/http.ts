import {
  Cause,
  Config,
  ConfigProvider,
  Effect,
  Layer,
  ManagedRuntime,
  Option,
  Redacted,
  Schema,
} from "effect"
import { AdminDenied } from "./access"
import { BundleName, SecretName } from "./config"
import { importMasterKey, importWrappingKey, MasterKeys, Wrapping } from "./crypto"
import { exchange } from "./exchange"
import { Access, loadAccess } from "./policies"
import { JwksUnavailable, Refused } from "./refusal"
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

// The keys, read from the Worker's secrets. They stay Redacted until they are
// imported, so logging or printing the config never shows them. An empty
// value counts as unset.
export const PortonaKeys = Config.all({
  master: Config.Redacted("BROKER_MASTER_KEY"),
  previousMaster: Config.option(Config.Redacted("BROKER_MASTER_KEY_PREVIOUS")),
  wrapping: Config.option(Config.Redacted("PORTONA_WRAPPING_KEY")),
  audience: Config.option(Config.String("BROKER_AUDIENCE")),
})
const keysFor = (env: PortonaEnv) => PortonaKeys.parse(ConfigProvider.fromUnknown(env))

export const masterKeysFor = (env: PortonaEnv) =>
  Layer.effect(
    MasterKeys,
    Effect.gen(function* () {
      const keys = yield* keysFor(env)
      const current = yield* importMasterKey(Redacted.value(keys.master))
      const previous = Option.isSome(keys.previousMaster)
        ? yield* importMasterKey(Redacted.value(keys.previousMaster.value))
        : undefined
      return { current, previous }
    }),
  )

// The wrapping key, for admin writes and the backfill, or no Wrapping service
// when PORTONA_WRAPPING_KEY is unset.
export const wrappingFor = (env: PortonaEnv) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const keys = yield* keysFor(env)
      if (Option.isNone(keys.wrapping)) return Layer.empty
      if (Option.isNone(keys.audience))
        return yield* Effect.die(new Error("BROKER_AUDIENCE is not set"))
      const key = yield* importWrappingKey(Redacted.value(keys.wrapping.value))
      return Layer.succeed(Wrapping, { ...key, audience: keys.audience.value })
    }),
  )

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

// The exchange's services, built once for each env. In a Worker, env is the
// same object for the life of an isolate, so warm requests reuse the imported
// master and wrapping keys and the decoded access configuration. A failed
// build stays failed for the isolate, as it would on every request anyway; a
// new deploy (new secrets or config) starts new isolates.
const exchangeRuntimes = new WeakMap<
  PortonaEnv,
  ManagedRuntime.ManagedRuntime<Db | Access | MasterKeys, unknown>
>()
const exchangeServices = (env: PortonaEnv) => {
  let runtime = exchangeRuntimes.get(env)
  if (!runtime) {
    runtime = ManagedRuntime.make(optionalWrapping(env).pipe(Layer.provideMerge(servicesFor(env))))
    exchangeRuntimes.set(env, runtime)
  }
  return runtime.contextEffect
}

// An admin request's own refusal, such as a missing secret or a bad body.
export class HttpError extends Schema.TaggedError<HttpError>()("HttpError", {
  status: Schema.Number,
  error: Schema.String,
}) {}

// What the caller sees for each failure, for the exchange and the admin API.
// Every refusal answers one 403 per surface, with its reason only in the audit
// log or the console. Anything not in this table is a 500 that names nothing;
// its log line carries tags, bundle and secret names, never values.
type Failure = Refused | AdminDenied | JwksUnavailable | HttpError
const answers: { [T in Failure["_tag"]]: (failure: Extract<Failure, { _tag: T }>) => Response } = {
  Refused: () => json(403, { error: "refused" }),
  AdminDenied: (denied) => {
    console.warn("admin denied", denied.reason)
    return json(403, { error: "forbidden" })
  },
  JwksUnavailable: () => json(503, { error: "unavailable" }),
  HttpError: (e) => json(e.status, { error: e.error }),
}
const isFailure = (e: unknown): e is Failure =>
  e instanceof Refused ||
  e instanceof AdminDenied ||
  e instanceof JwksUnavailable ||
  e instanceof HttpError

export const answerFailures =
  (logAs: string) =>
  <E, R>(self: Effect.Effect<Response, E, R>): Effect.Effect<Response, never, R> =>
    self.pipe(
      Effect.catch((e) =>
        isFailure(e)
          ? Effect.sync(() => (answers[e._tag] as (failure: Failure) => Response)(e))
          : Effect.fail(e),
      ),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          console.error(logAs, Cause.pretty(cause))
          return json(500, { error: "internal" })
        }),
      ),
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
    }).pipe(Effect.provide(jwks), Effect.provide(yield* exchangeServices(env)))
    return json(200, result)
  }).pipe(answerFailures("exchange failed"))
