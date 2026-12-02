import { Cause, Effect, Layer, Option, Schema } from "effect"
import { AccessJwks, RemoteAccessJwks, verifyAdmin } from "./access"
import { BundleName, decodeAdminConfig, SecretName } from "./config"
import { MasterKeys, MAX_VALUE_BYTES, Wrapping } from "./crypto"
import { inMaintenance, json, readCapped, servicesFor, wrappingFor, type PortonaEnv } from "./http"
import { conflictOf, listLedger, recordEnvironment } from "./ledger"
import { Access, environmentFor } from "./policies"
import {
  deleteFederation,
  deleteSecret,
  listAudit,
  listFederations,
  listSecrets,
  reencryptSecrets,
  setDetails,
  setFederation,
  setSecret,
  listDataKeyReads,
} from "./store"
import { backfill } from "./backfill"
import { importVerifyKey, verifySecrets } from "./verify"

// Every path that is not public (see src/server.ts), which includes /admin.
// Cloudflare Access guards /admin, and this handler verifies Access's token
// itself before serving anything: the admin page, or the JSON API under
// /admin/api that the page calls. There are no TanStack server functions;
// src/server.ts refuses /_serverFn.

const SetRequest = Schema.Struct({ bundle: BundleName, name: SecretName, value: Schema.String })
const DeleteRequest = Schema.Struct({ bundle: BundleName, name: SecretName })
// Inventory text: never a value, so it is shown in full.
const Text = (max: number) =>
  Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max)))
const DetailsRequest = Schema.Struct({
  bundle: BundleName,
  name: SecretName,
  owner: Text(200),
  // The date it should be rotated by.
  expires_at: Schema.NullOr(Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))),
  notes: Text(2000),
})
const FederationName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/))
const FederationRequest = Schema.Struct({
  bundle: BundleName,
  name: FederationName,
  provider: Schema.Literals(["entra", "aws", "gcp", "other"]),
  issuer: Schema.String.check(Schema.isPattern(/^https:\/\/\S{1,200}$/)),
  subject: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
  reference: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
  owner: Text(200),
  verified: Schema.Boolean,
})
const DeleteFederationRequest = Schema.Struct({ bundle: BundleName, name: FederationName })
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
    return yield* api(request, url, admin, env).pipe(
      Effect.provide(wrappingFor(env).pipe(Layer.provideMerge(servicesFor(env)))),
    )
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

// New secrets and federations go only into configured environments.
const requireEnvironment = (bundle: string) =>
  Effect.gen(function* () {
    if (!environmentFor(yield* Access, bundle)) {
      return yield* new HttpError({ status: 400, error: "unknown_bundle" })
    }
  })

// Every change to a configured environment with an ID needs it to match the
// ledger, recording it if it's new. Rows of an environment no longer
// configured can still be cleaned up.
// Returns the environment's ID, for writing its data-keyed copies.
const requireLedger = (bundle: string) =>
  Effect.gen(function* () {
    const id = environmentFor(yield* Access, bundle)?.id ?? undefined
    if (id && (yield* recordEnvironment(id, bundle))) {
      return yield* new HttpError({ status: 409, error: "environment_mismatch" })
    }
    return id
  })

const api = Effect.fnUntraced(function* (request: Request, url: URL, admin: string, env: AdminEnv) {
  switch (`${request.method} ${url.pathname}`) {
    case "GET /admin/api/bundles": {
      const access = yield* Access
      const { current } = yield* MasterKeys
      const secrets = yield* listSecrets()
      const federations = yield* listFederations()
      const ledger = yield* listLedger()
      const dataKeyReads = new Set(yield* listDataKeyReads())
      const bundles = new Set([
        ...Object.keys(access.environments),
        ...secrets.map((s) => s.bundle),
        ...federations.map((f) => f.bundle),
      ])
      return json(200, {
        admin,
        keyId: current.id,
        // null until `portona-keys init` sets it
        wrappingKeyId: Option.getOrNull(
          Option.map(yield* Effect.serviceOption(Wrapping), (w) => w.id),
        ),
        maintenance: inMaintenance(env),
        bundles: [...bundles].sort().map((bundle) => {
          const environment = environmentFor(access, bundle)
          return {
            bundle,
            // undefined for rows left behind by an environment no longer configured
            environment,
            // Read only: listing never records. undefined for PORTONA_POLICIES
            // bundles, which have no ID; null when the ledger agrees;
            // "unrecorded" until its first use records it.
            ledger: environment?.id
              ? (conflictOf(ledger, environment.id, bundle) ?? null)
              : undefined,
            // Whether exchanges read its data-keyed copies (M3 phase 3).
            dataKeyReads: dataKeyReads.has(bundle),
            grants: access.grants.filter((g) => g.environment === bundle),
            secrets: secrets.filter((s) => s.bundle === bundle),
            federations: federations.filter((f) => f.bundle === bundle),
          }
        }),
      })
    }
    case "GET /admin/api/audit": {
      const before = Number(url.searchParams.get("before") ?? "") || undefined
      return json(200, { entries: yield* listAudit(before, AUDIT_PAGE_SIZE) })
    }
    case "POST /admin/api/set": {
      const body = yield* readBody(request, SetRequest)
      yield* requireEnvironment(body.bundle)
      const environment_id = yield* requireLedger(body.bundle)
      const result = yield* setSecret({ ...body, actor: admin, environment_id }).pipe(
        Effect.catchTags({
          ValueTooLarge: () => Effect.fail(new HttpError({ status: 413, error: "too_large" })),
          WriteConflict: () => Effect.fail(new HttpError({ status: 409, error: "conflict" })),
        }),
      )
      return json(200, result)
    }
    case "POST /admin/api/delete": {
      const body = yield* readBody(request, DeleteRequest)
      const environment_id = yield* requireLedger(body.bundle)
      const { deleted } = yield* deleteSecret({ ...body, actor: admin, environment_id })
      return deleted ? json(200, { deleted }) : json(404, { error: "not_found" })
    }
    case "POST /admin/api/details": {
      const body = yield* readBody(request, DetailsRequest)
      const environment_id = yield* requireLedger(body.bundle)
      const { updated } = yield* setDetails({ ...body, actor: admin, environment_id })
      return updated ? json(200, { updated }) : json(404, { error: "not_found" })
    }
    case "POST /admin/api/federation": {
      const body = yield* readBody(request, FederationRequest)
      yield* requireEnvironment(body.bundle)
      yield* requireLedger(body.bundle)
      yield* setFederation({ ...body, actor: admin })
      return json(200, { saved: true })
    }
    case "POST /admin/api/federation/delete": {
      const body = yield* readBody(request, DeleteFederationRequest)
      yield* requireLedger(body.bundle)
      const { deleted } = yield* deleteFederation({ ...body, actor: admin })
      return deleted ? json(200, { deleted }) : json(404, { error: "not_found" })
    }
    case "POST /admin/api/backfill": {
      const wrapping = yield* Effect.serviceOption(Wrapping)
      if (Option.isNone(wrapping)) {
        return yield* new HttpError({ status: 409, error: "no_wrapping_key" })
      }
      return json(200, yield* backfill(admin).pipe(Effect.provideService(Wrapping, wrapping.value)))
    }
    // Read-only, so it also answers in maintenance, mid-recovery. Digests,
    // never values (src/verify.ts).
    case "GET /admin/api/verify": {
      const wrapping = yield* Effect.serviceOption(Wrapping)
      if (Option.isNone(wrapping) || !env.PORTONA_WRAPPING_KEY) {
        return yield* new HttpError({ status: 409, error: "no_wrapping_key" })
      }
      const key = yield* importVerifyKey(env.PORTONA_WRAPPING_KEY)
      return json(200, {
        keyId: (yield* MasterKeys).current.id,
        wrappingKeyId: wrapping.value.id,
        ...(yield* verifySecrets(key).pipe(Effect.provideService(Wrapping, wrapping.value))),
      })
    }
    case "POST /admin/api/reencrypt":
      return json(200, yield* reencryptSecrets(admin))
    default:
      return json(404, { error: "not_found" })
  }
})
