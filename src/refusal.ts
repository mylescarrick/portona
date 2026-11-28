import { Schema } from "effect"

// Why an exchange was refused. Each reason is written to the audit log; the
// client only ever sees a generic refusal.
export const RefusalReason = Schema.Literals([
  "malformed_token",
  "alg_not_allowed",
  "unknown_key",
  "bad_signature",
  "wrong_iss",
  "wrong_aud",
  "missing_claim",
  "expired",
  "not_yet_valid",
  "lifetime_too_long",
  "replayed_jti",
  "unknown_bundle",
  "policy_mismatch",
])
export type RefusalReason = typeof RefusalReason.Type

export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  reason: RefusalReason,
  detail: Schema.optional(Schema.String),
}) {}

export const outcomeOf = (refused: Refused) =>
  refused.detail ? `${refused.reason}:${refused.detail}` : refused.reason
