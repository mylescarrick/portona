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
import { importWrappingKey, Wrapping } from "./crypto"
import { exchange } from "./exchange"
import { Access, loadAccess } from "./policies"
import { JwksUnavailable, Refused } from "./refusal"
import { Db } from "./store"
import { Jwks, RemoteJwks } from "./token"

// 64 names of the longest allowed length fit.
export const MAX_BODY_BYTES = 16 * 1024
export const MAX_NAMES = 64

// `environment` names what to fetch. With `names`, only those secrets are
// fetched.
export const ExchangeRequest = Schema.Struct({
  environment: BundleName,
  names: Schema.optionalKey(
    Schema.Array(SecretName).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_NAMES)),
  ),
})

// What the Worker's bindings provide. Access configuration that fails to
// validate fails every exchange closed, with a 500. PORTONA_WRAPPING_KEY is
// set by `portona-keys init`, outside the deploy, and
// PORTONA_WRAPPING_KEY_PREVIOUS only while rotating it; PORTONA_MAINTENANCE
// only while recovering. None is declared in the stack.
export type PortonaEnv = Omit<Env, "PORTONA_ACCESS"> & {
  readonly PORTONA_ACCESS?: unknown
  readonly PORTONA_WRAPPING_KEY?: string
  readonly PORTONA_WRAPPING_KEY_PREVIOUS?: string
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
  wrapping: Config.Redacted("PORTONA_WRAPPING_KEY"),
  previousWrapping: Config.option(Config.Redacted("PORTONA_WRAPPING_KEY_PREVIOUS")),
  audience: Config.String("BROKER_AUDIENCE"),
})

// The wrapping keys. Without PORTONA_WRAPPING_KEY the Worker can neither
// store nor read a secret, so every exchange and admin request fails with a
// 500 until `portona-keys init` sets it.
export const wrappingFor = (env: PortonaEnv) =>
  Layer.effect(
    Wrapping,
    Effect.gen(function* () {
      const keys = yield* PortonaKeys.parse(ConfigProvider.fromUnknown(env))
      const current = yield* importWrappingKey(Redacted.value(keys.wrapping), keys.audience)
      const previous = Option.isSome(keys.previousWrapping)
        ? yield* importWrappingKey(Redacted.value(keys.previousWrapping.value), keys.audience)
        : undefined
      if (previous?.id === current.id) {
        return yield* Effect.die(new Error("PORTONA_WRAPPING_KEY_PREVIOUS is the current key"))
      }
      return { current, previous }
    }),
  )

export const servicesFor = (env: PortonaEnv) =>
  Layer.mergeAll(
    Layer.succeed(Db, env.DB),
    Layer.effect(Access, loadAccess(env.PORTONA_ACCESS)),
    wrappingFor(env),
  )

// The exchange's services, built once for each env. In a Worker, env is the
// same object for the life of an isolate, so warm requests reuse the imported
// wrapping keys and the decoded access configuration. A failed build stays
// failed for the isolate, as it would on every request anyway; a new deploy
// (new secrets or config) starts new isolates.
const exchangeRuntimes = new WeakMap<
  PortonaEnv,
  ManagedRuntime.ManagedRuntime<Db | Access | Wrapping, unknown>
>()
const exchangeServices = (env: PortonaEnv) => {
  let runtime = exchangeRuntimes.get(env)
  if (!runtime) {
    runtime = ManagedRuntime.make(servicesFor(env))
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

    const { environment, names } = body.value
    const result = yield* exchange({
      token,
      environment,
      names: names && [...new Set(names)],
      audience: env.BROKER_AUDIENCE,
    }).pipe(Effect.provide(jwks), Effect.provide(yield* exchangeServices(env)))
    return json(200, result)
  }).pipe(answerFailures("exchange failed"))
