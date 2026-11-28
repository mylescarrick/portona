import { Cause, Effect, Layer, Schema } from "effect"
import { AccessJwks, RemoteAccessJwks, verifyAdmin } from "./access"
import { BundleName, decodeAdminConfig } from "./config"
import { MasterKeys, MAX_VALUE_BYTES } from "./crypto"
import { inMaintenance, json, readCapped, servicesFor, type PortonaEnv } from "./http"
import { Policies, policyFor } from "./policies"
import { deleteSecret, listAudit, listSecrets, reencryptSecrets, setSecret } from "./store"

// Every path that is not public (see src/server.ts), which includes /admin.
// Cloudflare Access guards /admin, and this handler verifies Access's token
// itself before serving anything: the admin page, or the JSON API under
// /admin/api that the page calls. There are no TanStack server functions;
// src/server.ts refuses /_serverFn.

// Secrets become environment variables, so their names must be valid ones.
export const SecretName = Schema.String.check(Schema.isPattern(/^[A-Z_][A-Z0-9_]{0,127}$/))
const SetRequest = Schema.Struct({ bundle: BundleName, name: SecretName, value: Schema.String })
const DeleteRequest = Schema.Struct({ bundle: BundleName, name: SecretName })
// A value of MAX_VALUE_BYTES, JSON-escaped, fits with room to spare.
const MAX_BODY_BYTES = 8 * MAX_VALUE_BYTES
const AUDIT_PAGE_SIZE = 50

type AdminEnv = PortonaEnv & { readonly PORTONA_ADMIN?: unknown }

class HttpError extends Schema.TaggedError<HttpError>()("HttpError", {
  status: Schema.Number,
  error: Schema.String,
}) {}

const readBody = <S extends Schema.Top>(request: Request, schema: S) =>
  Effect.gen(function* () {
    const text = yield* readCapped(request, MAX_BODY_BYTES)
    if (text === undefined) return yield* new HttpError({ status: 413, error: "too_large" })
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError(() => new HttpError({ status: 400, error: "bad_request" })),
    )
  })

export const handleAdmin = (
  request: Request,
  env: AdminEnv,
  page: () => Promise<Response>,
  accessJwks: Layer.Layer<AccessJwks> = RemoteAccessJwks,
): Effect.Effect<Response> =>
  Effect.gen(function* () {
    if (env.PORTONA_ADMIN === undefined) return json(404, { error: "not_found" })
    const config = yield* decodeAdminConfig(env.PORTONA_ADMIN)
    const admin = yield* verifyAdmin(request, config)

    const url = new URL(request.url)
    if (!url.pathname.startsWith("/admin/api/")) return yield* Effect.promise(page)

    // A cross-site page cannot set this header without a preflight, which
    // the API never answers, and browsers always send Origin on POST.
    if (
      request.method !== "GET" &&
      (request.headers.get("x-broker-request") !== "1" ||
        request.headers.get("origin") !== url.origin)
    ) {
      return yield* new HttpError({ status: 403, error: "forbidden" })
    }
    if (request.method !== "GET" && inMaintenance(env)) {
      return yield* new HttpError({ status: 503, error: "maintenance" })
    }
    return yield* api(request, url, admin, env).pipe(Effect.provide(servicesFor(env)))
  }).pipe(
    Effect.provide(accessJwks),
    Effect.catchTags({
      AdminDenied: (denied) =>
        Effect.sync(() => {
          console.warn("admin denied", denied.reason)
          return json(403, { error: "forbidden" })
        }),
      JwksUnavailable: () => Effect.succeed(json(503, { error: "unavailable" })),
      HttpError: (e) => Effect.succeed(json(e.status, { error: e.error })),
    }),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        console.error("admin request failed", Cause.pretty(cause))
        return json(500, { error: "internal" })
      }),
    ),
  )

const api = Effect.fnUntraced(function* (request: Request, url: URL, admin: string, env: AdminEnv) {
  switch (`${request.method} ${url.pathname}`) {
    case "GET /admin/api/bundles": {
      const policies = yield* Policies
      const { current } = yield* MasterKeys
      const secrets = yield* listSecrets()
      const bundles = [...new Set([...Object.keys(policies), ...secrets.map((s) => s.bundle)])]
      return json(200, {
        admin,
        keyId: current.id,
        maintenance: inMaintenance(env),
        bundles: bundles.sort().map((bundle) => ({
          bundle,
          // false for rows left behind by a bundle no longer in the policies
          configured: policyFor(policies, bundle) !== undefined,
          secrets: secrets.filter((s) => s.bundle === bundle),
        })),
      })
    }
    case "GET /admin/api/audit": {
      const before = Number(url.searchParams.get("before") ?? "") || undefined
      return json(200, { entries: yield* listAudit(before, AUDIT_PAGE_SIZE) })
    }
    case "POST /admin/api/set": {
      const body = yield* readBody(request, SetRequest)
      if (!policyFor(yield* Policies, body.bundle)) {
        return yield* new HttpError({ status: 400, error: "unknown_bundle" })
      }
      const result = yield* setSecret({ ...body, actor: admin }).pipe(
        Effect.catchTags({
          ValueTooLarge: () => Effect.fail(new HttpError({ status: 413, error: "too_large" })),
          WriteConflict: () => Effect.fail(new HttpError({ status: 409, error: "conflict" })),
        }),
      )
      return json(200, result)
    }
    case "POST /admin/api/delete": {
      const body = yield* readBody(request, DeleteRequest)
      const { deleted } = yield* deleteSecret({ ...body, actor: admin })
      return deleted ? json(200, { deleted }) : json(404, { error: "not_found" })
    }
    case "POST /admin/api/reencrypt":
      return json(200, yield* reencryptSecrets(admin))
    default:
      return json(404, { error: "not_found" })
  }
})
