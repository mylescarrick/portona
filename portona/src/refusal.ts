import { Schema } from "effect"

// Why an exchange was refused. Each reason is written to the audit log; the
// client only ever sees a generic refusal.
export const RefusalReason = Schema.Literals([
  "malformed_token",
  "unknown_issuer",
  "alg_not_allowed",
  "unknown_key",
  "bad_signature",
  "wrong_iss",
  "wrong_aud",
  "missing_claim",
  "invalid_claim",
  "expired",
  "not_yet_valid",
  "lifetime_too_long",
  "replayed_jti",
  "unknown_bundle",
  // No grant names the environment.
  "no_grant",
  // The token matches no grant to the environment. The detail is the claim
  // that failed, when the environment has one grant.
  "policy_mismatch",
  // Every grant the token matches has expired. The detail is one's ID.
  "grant_expired",
  // No names were asked for, and no matching grant covers every secret.
  "names_required",
  // The detail is a name no matching grant covers.
  "name_not_granted",
  // The detail is a name the environment has no secret for.
  "name_missing",
  // The configuration's ID or name for the environment disagrees with the
  // ledger (src/ledger.ts). The detail is retired, renamed or recreated.
  "environment_mismatch",
])
export type RefusalReason = typeof RefusalReason.Type

export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  reason: RefusalReason,
  detail: Schema.optional(Schema.String),
}) {}

// Refusals of tokens whose signature never verified. Anyone can send these, so
// they are logged rather than written to D1, where they could grow the audit
// table without bound. Every other refusal is of a token the issuer signed.
const UNSIGNED: ReadonlySet<RefusalReason> = new Set([
  "malformed_token",
  "unknown_issuer",
  "alg_not_allowed",
  "unknown_key",
  "bad_signature",
])
export const isUnsigned = (refused: Refused) => UNSIGNED.has(refused.reason)

export const outcomeOf = (refused: Refused) =>
  refused.detail ? `${refused.reason}:${refused.detail}` : refused.reason

// The issuer's keys could not be fetched or read. Not a refusal of the token:
// the exchange fails as the broker's own error.
export class JwksUnavailable extends Schema.TaggedError<JwksUnavailable>()("JwksUnavailable", {
  message: Schema.String,
}) {}
