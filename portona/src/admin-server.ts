import { Cause, Context, Effect, Layer, Redacted, type Types } from "effect"
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { AdminApi, BadRequest, Conflict, NotFound, TooLarge } from "./admin-api"
import { Wrapping } from "./crypto"
import { inMaintenance, type PortonaEnv } from "./http"
import { conflictOf, listLedger, recordEnvironment } from "./ledger"
import { Access, environmentFor } from "./policies"
import {
  deleteFederation,
  deleteSecret,
  listActiveDataKeys,
  listWrappingKeyIds,
  listAudit,
  listFederations,
  listSecrets,
  rewrapDataKeys,
  rotateDataKey,
  setDetails,
  setFederation,
  setSecret,
} from "./store"
import { importVerifyKey, verifySecrets } from "./verify"

// The admin API's handlers (src/admin-api.ts). src/admin.ts imports this
// module only for /admin/api requests, so exchanges never load it, and runs a
// request here only after verifying Access, the CSRF header, maintenance and
// the body size.

const AUDIT_PAGE_SIZE = 50

// The verified admin and the Worker's env, for one request.
export class AdminRequest extends Context.Service<
  AdminRequest,
  { readonly admin: string; readonly env: PortonaEnv }
>()("portona/AdminRequest") {}

// The ID of a configured environment, which must match the ledger (recording
// it if it's new). New secrets and federations go only into configured
// environments.
const configuredId = (bundle: string) =>
  Effect.gen(function* () {
    const environment = environmentFor(yield* Access, bundle)
    if (!environment) return yield* new BadRequest({ error: "unknown_bundle" })
    if (yield* recordEnvironment(environment.id, bundle)) {
      return yield* new Conflict({ error: "environment_mismatch" })
    }
    return environment.id
  })

// The ID that rows of `bundle` are stored under: the configured one, checked
// against the ledger, or, for a name no longer configured, its live ledger
// row, so what it left behind can still be cleaned up.
const storedId = (bundle: string) =>
  Effect.gen(function* () {
    if (environmentFor(yield* Access, bundle)) return yield* configuredId(bundle)
    const live = (yield* listLedger()).find((row) => row.name === bundle && !row.retired_at)
    if (!live) return yield* new NotFound({ error: "not_found" })
    return live.id
  })

const AdminHandlers = HttpApiBuilder.group(AdminApi, "admin", (handlers) =>
  Effect.succeed(
    handlers
      .handle("bundles", () =>
        Effect.gen(function* () {
          const { admin, env } = yield* AdminRequest
          const access = yield* Access
          const { current, previous } = yield* Wrapping
          const secrets = yield* listSecrets()
          const federations = yield* listFederations()
          const ledger = yield* listLedger()
          const dataKeys = yield* listActiveDataKeys()
          const wrappingKeys = yield* listWrappingKeyIds()
          const bundles = new Set([
            ...Object.keys(access.environments),
            ...secrets.map((s) => s.bundle),
            ...federations.map((f) => f.bundle),
          ])
          return {
            admin,
            wrappingKeyId: current.id,
            previousWrappingKeyId: previous?.id ?? null,
            wrappingKeys,
            maintenance: inMaintenance(env),
            bundles: [...bundles].sort().map((bundle) => {
              const environment = environmentFor(access, bundle)
              return {
                bundle,
                ...(environment && {
                  environment,
                  // Read only: listing never records.
                  ledger: conflictOf(ledger, environment.id, bundle) ?? null,
                }),
                dataKeyVersion: dataKeys.get(bundle) ?? null,
                grants: access.grants.filter((g) => g.environment === bundle),
                secrets: secrets.filter((s) => s.bundle === bundle),
                federations: federations.filter((f) => f.bundle === bundle),
              }
            }),
          }
        }),
      )
      .handle("audit", ({ query }) =>
        Effect.map(
          listAudit(Number(query.before ?? "") || undefined, AUDIT_PAGE_SIZE),
          (entries) => ({ entries }),
        ),
      )
      .handle("set", ({ payload }) =>
        Effect.gen(function* () {
          const { admin } = yield* AdminRequest
          const environment_id = yield* configuredId(payload.bundle)
          return yield* setSecret({
            bundle: payload.bundle,
            environment_id,
            name: payload.name,
            value: Redacted.value(payload.value),
            actor: admin,
          }).pipe(
            Effect.catchTags({
              ValueTooLarge: () => Effect.fail(new TooLarge({ error: "too_large" })),
              WriteConflict: () => Effect.fail(new Conflict({ error: "conflict" })),
            }),
          )
        }),
      )
      .handle("delete", ({ payload }) =>
        Effect.gen(function* () {
          const { admin } = yield* AdminRequest
          const environment_id = yield* storedId(payload.bundle)
          const { deleted } = yield* deleteSecret({ ...payload, environment_id, actor: admin })
          if (!deleted) return yield* new NotFound({ error: "not_found" })
          return { deleted }
        }),
      )
      .handle("details", ({ payload }) =>
        Effect.gen(function* () {
          const { admin } = yield* AdminRequest
          const environment_id = yield* storedId(payload.bundle)
          const { updated } = yield* setDetails({ ...payload, environment_id, actor: admin })
          if (!updated) return yield* new NotFound({ error: "not_found" })
          return { updated }
        }),
      )
      .handle("federation", ({ payload }) =>
        Effect.gen(function* () {
          const { admin } = yield* AdminRequest
          const environment_id = yield* configuredId(payload.bundle)
          yield* setFederation({ ...payload, environment_id, actor: admin })
          return { saved: true }
        }),
      )
      .handle("deleteFederation", ({ payload }) =>
        Effect.gen(function* () {
          const { admin } = yield* AdminRequest
          const environment_id = yield* storedId(payload.bundle)
          const { deleted } = yield* deleteFederation({ ...payload, environment_id, actor: admin })
          if (!deleted) return yield* new NotFound({ error: "not_found" })
          return { deleted }
        }),
      )
      .handle("rotate", ({ payload }) =>
        Effect.gen(function* () {
          const { admin } = yield* AdminRequest
          const environment_id = yield* configuredId(payload.bundle)
          return yield* rotateDataKey({ bundle: payload.bundle, environment_id, actor: admin })
        }),
      )
      .handle("rewrap", () =>
        Effect.gen(function* () {
          const { admin } = yield* AdminRequest
          if (!(yield* Wrapping).previous) {
            return yield* new Conflict({ error: "no_previous_wrapping_key" })
          }
          return yield* rewrapDataKeys(admin)
        }),
      )
      // Digests, never values (src/verify.ts).
      .handle("verify", () =>
        Effect.gen(function* () {
          const { env } = yield* AdminRequest
          const key = yield* importVerifyKey(env.PORTONA_WRAPPING_KEY ?? "")
          return {
            wrappingKeyId: (yield* Wrapping).current.id,
            ...(yield* verifySecrets(key)),
          }
        }),
      ),
  ),
)

const json = (status: number, error: string) => HttpServerResponse.jsonUnsafe({ error }, { status })

// Failures the API's own errors don't cover: a body that doesn't decode is a
// 400 bad_request, as before, an unknown path or method a 404, and anything
// else a 500 that names nothing. Decode failures aren't logged, as the body
// may hold a value.
// The router's types only let a middleware handle errors it declares; this one
// answers every failure, hence the cast.
const Failures = HttpRouter.middleware(
  (app) =>
    Effect.catchCause(app, (cause) =>
      Effect.sync(() => {
        const failure = Cause.squash(cause) as { _tag?: string; reason?: { _tag?: string } }
        if (failure._tag === "HttpApiSchemaError") return json(400, "bad_request")
        if (failure._tag === "HttpApiPayloadTooLarge") return json(413, "too_large")
        if (failure._tag === "HttpServerError" && failure.reason?._tag === "RouteNotFound") {
          return json(404, "not_found")
        }
        // Errors here carry tags, bundle and secret names, never values.
        console.error("admin request failed", Cause.pretty(cause))
        return json(500, "internal")
      }),
    ) as Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
  { global: true },
)

export const { handler: adminApi } = HttpRouter.toWebHandler(
  Layer.mergeAll(HttpApiBuilder.layer(AdminApi).pipe(Layer.provide(AdminHandlers)), Failures).pipe(
    Layer.provide(HttpServer.layerServices),
  ),
  { disableLogger: true },
)
