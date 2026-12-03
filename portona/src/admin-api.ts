import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { BundleName, Grant, SecretName } from "./config"

// The admin JSON API under /admin/api, as a typed HttpApi. This module holds
// schemas only, so the admin page can build its client from it without any
// server code. src/admin-server.ts implements it, and src/admin.ts verifies
// the Access token, the CSRF header, maintenance and the body size before any
// of it runs. No response carries a secret value.

// Failures, each one status, answered as {"error": "<code>"}.
export class BadRequest extends Schema.Error<BadRequest>("BadRequest")(
  { error: Schema.Literals(["bad_request", "unknown_bundle"]) },
  { httpApiStatus: 400 },
) {}
export class NotFound extends Schema.Error<NotFound>("NotFound")(
  { error: Schema.Literal("not_found") },
  { httpApiStatus: 404 },
) {}
export class Conflict extends Schema.Error<Conflict>("Conflict")(
  { error: Schema.Literals(["conflict", "environment_mismatch", "no_wrapping_key"]) },
  { httpApiStatus: 409 },
) {}
export class TooLarge extends Schema.Error<TooLarge>("TooLarge")(
  { error: Schema.Literal("too_large") },
  { httpApiStatus: 413 },
) {}

// Inventory text: never a value, so it is shown in full.
const Text = (max: number) =>
  Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max)))
export const FederationName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/))

// The value is Redacted as soon as it is decoded, so it never shows in a log,
// an error or a printed request.
export const SetRequest = Schema.Struct({
  bundle: BundleName,
  name: SecretName,
  value: Schema.RedactedFromValue(Schema.String),
})
export const DeleteRequest = Schema.Struct({ bundle: BundleName, name: SecretName })
export const DetailsRequest = Schema.Struct({
  bundle: BundleName,
  name: SecretName,
  owner: Text(200),
  // The date it should be rotated by.
  expires_at: Schema.NullOr(Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))),
  notes: Text(2000),
})
export const FederationRequest = Schema.Struct({
  bundle: BundleName,
  name: FederationName,
  provider: Schema.Literals(["entra", "aws", "gcp", "other"]),
  issuer: Schema.String.check(Schema.isPattern(/^https:\/\/\S{1,200}$/)),
  subject: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
  reference: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(400)),
  owner: Text(200),
  verified: Schema.Boolean,
})
export const DeleteFederationRequest = Schema.Struct({ bundle: BundleName, name: FederationName })

// What the page shows about a stored secret: never its value.
export const SecretInfo = Schema.Struct({
  bundle: Schema.String,
  name: Schema.String,
  version: Schema.Number,
  key_id: Schema.String,
  updated_at: Schema.String,
  updated_by: Schema.String,
  data_keyed: Schema.Boolean,
  owner: Schema.NullOr(Schema.String),
  expires_at: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
})
export const Federation = Schema.Struct({
  bundle: Schema.String,
  name: Schema.String,
  provider: Schema.String,
  issuer: Schema.String,
  subject: Schema.String,
  reference: Schema.String,
  owner: Schema.NullOr(Schema.String),
  verified_at: Schema.NullOr(Schema.String),
  updated_at: Schema.String,
  updated_by: Schema.String,
})
export const LedgerConflict = Schema.Struct({
  kind: Schema.Literals(["retired", "renamed", "recreated"]),
  ledger: Schema.Struct({ id: Schema.String, name: Schema.String }),
})
export const Bundle = Schema.Struct({
  bundle: Schema.String,
  // Absent for rows left behind by an environment no longer configured.
  environment: Schema.optionalKey(
    Schema.Struct({ id: Schema.NullOr(Schema.String), protected: Schema.Boolean }),
  ),
  // Absent for PORTONA_POLICIES bundles, which have no ID; null when the
  // ledger agrees; "unrecorded" until its first use records it.
  ledger: Schema.optionalKey(
    Schema.Union([Schema.Null, Schema.Literal("unrecorded"), LedgerConflict]),
  ),
  // Whether exchanges read its data-keyed copies.
  dataKeyReads: Schema.Boolean,
  grants: Schema.Array(Schema.Struct({ id: Schema.String, ...Grant.fields })),
  secrets: Schema.Array(SecretInfo),
  federations: Schema.Array(Federation),
})
export const Bundles = Schema.Struct({
  admin: Schema.String,
  keyId: Schema.String,
  // null until `portona-keys init` sets it
  wrappingKeyId: Schema.NullOr(Schema.String),
  maintenance: Schema.Boolean,
  bundles: Schema.Array(Bundle),
})
export const AuditRow = Schema.Struct({
  id: Schema.Number,
  at: Schema.String,
  actor: Schema.String,
  thread_id: Schema.NullOr(Schema.String),
  action: Schema.String,
  bundle: Schema.String,
  names: Schema.Array(Schema.String),
  outcome: Schema.String,
  environment_id: Schema.NullOr(Schema.String),
  issuer: Schema.NullOr(Schema.String),
  grant_ids: Schema.NullOr(Schema.Array(Schema.String)),
})
export const BackfillResult = Schema.Struct({
  copied: Schema.Number,
  remaining: Schema.Number,
  refused: Schema.Array(
    Schema.Struct({ bundle: Schema.String, name: Schema.String, reason: Schema.String }),
  ),
  quarantined: Schema.Array(Schema.Struct({ bundle: Schema.String, secrets: Schema.Number })),
  switched: Schema.Array(Schema.String),
})
export const VerifyResult = Schema.Struct({
  keyId: Schema.String,
  wrappingKeyId: Schema.String,
  summary: Schema.Struct({
    rows: Schema.Number,
    undecryptable: Schema.Number,
    copies: Schema.Struct({
      ok: Schema.Number,
      differs: Schema.Number,
      stale: Schema.Number,
      undecryptable: Schema.Number,
      none: Schema.Number,
    }),
    orphanCopies: Schema.Number,
  }),
  rows: Schema.Array(
    Schema.Struct({
      bundle: Schema.String,
      name: Schema.String,
      version: Schema.Number,
      key_id: Schema.String,
      row: Schema.Literals(["ok", "undecryptable"]),
      copy: Schema.Literals(["none", "ok", "stale", "undecryptable", "differs"]),
      digest: Schema.NullOr(Schema.String),
    }),
  ),
})

export class AdminApiGroup extends HttpApiGroup.make("admin", { topLevel: true }).add(
  HttpApiEndpoint.get("bundles", "/admin/api/bundles", { success: Bundles }),
  // A page of the audit log, newest first: rows with an id below `before`.
  HttpApiEndpoint.get("audit", "/admin/api/audit", {
    query: { before: Schema.optional(Schema.String) },
    success: Schema.Struct({ entries: Schema.Array(AuditRow) }),
  }),
  HttpApiEndpoint.post("set", "/admin/api/set", {
    payload: SetRequest,
    success: Schema.Struct({ version: Schema.Number }),
    error: [BadRequest, Conflict, TooLarge],
  }),
  HttpApiEndpoint.post("delete", "/admin/api/delete", {
    payload: DeleteRequest,
    success: Schema.Struct({ deleted: Schema.Boolean }),
    error: [BadRequest, Conflict, NotFound],
  }),
  HttpApiEndpoint.post("details", "/admin/api/details", {
    payload: DetailsRequest,
    success: Schema.Struct({ updated: Schema.Boolean }),
    error: [BadRequest, Conflict, NotFound],
  }),
  HttpApiEndpoint.post("federation", "/admin/api/federation", {
    payload: FederationRequest,
    success: Schema.Struct({ saved: Schema.Boolean }),
    error: [BadRequest, Conflict],
  }),
  HttpApiEndpoint.post("deleteFederation", "/admin/api/federation/delete", {
    payload: DeleteFederationRequest,
    success: Schema.Struct({ deleted: Schema.Boolean }),
    error: [BadRequest, Conflict, NotFound],
  }),
  HttpApiEndpoint.post("backfill", "/admin/api/backfill", {
    success: BackfillResult,
    error: Conflict,
  }),
  // Read-only, so it also answers in maintenance, mid-recovery.
  HttpApiEndpoint.get("verify", "/admin/api/verify", { success: VerifyResult, error: Conflict }),
  HttpApiEndpoint.post("reencrypt", "/admin/api/reencrypt", {
    success: Schema.Struct({ reencrypted: Schema.Number, remaining: Schema.Number }),
  }),
) {}

export class AdminApi extends HttpApi.make("portona-admin").add(AdminApiGroup) {}
