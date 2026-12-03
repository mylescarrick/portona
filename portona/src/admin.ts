import { Context, Effect, Layer } from "effect"
import { AccessJwks, RemoteAccessJwks, verifyAdmin } from "./access"
import { decodeAdminConfig } from "./config"
import { MAX_VALUE_BYTES } from "./crypto"
import {
  answerFailures,
  HttpError,
  inMaintenance,
  json,
  readCapped,
  servicesFor,
  wrappingFor,
  type PortonaEnv,
} from "./http"

// Every path that is not public (see src/server.ts), which includes /admin.
// Cloudflare Access guards /admin, and this handler verifies Access's token
// itself before serving anything: the admin page, or the JSON API under
// /admin/api that the page calls (src/admin-api.ts, served by
// src/admin-server.ts). There are no server functions; src/server.ts refuses
// /_serverFn in case a framework ever brings them back.

// A value of MAX_VALUE_BYTES, JSON-escaped, fits with room to spare.
const MAX_BODY_BYTES = 8 * MAX_VALUE_BYTES

type AdminEnv = PortonaEnv & { readonly PORTONA_ADMIN?: unknown }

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
    // The body is read here, counting bytes as they arrive, so the API only
    // ever decodes a body of at most MAX_BODY_BYTES.
    let capped = request
    if (request.method !== "GET" && request.method !== "HEAD") {
      const text = yield* readCapped(request, MAX_BODY_BYTES)
      if (text === undefined) return yield* new HttpError({ status: 413, error: "too_large" })
      capped = new Request(request, { body: text })
    }
    const { adminApi, AdminRequest } = yield* Effect.promise(() => import("./admin-server"))
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const services = yield* Layer.build(
          wrappingFor(env).pipe(Layer.provideMerge(servicesFor(env))),
        )
        return yield* Effect.promise(() =>
          adminApi(capped, Context.add(services, AdminRequest, { admin, env })),
        )
      }),
    )
  }).pipe(Effect.provide(accessJwks), answerFailures("admin request failed"))
