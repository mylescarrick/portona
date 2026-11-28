import { Schema } from "effect"

// The deployment's access policies, passed to the Worker as the
// PORTONA_POLICIES JSON binding. A deployment repository writes them as code
// and types them with `satisfies Policies`; `portona-assemble` and the Worker
// both validate them with this schema.

// Bundles are namespaced by owner, such as "outlearn/sync".
export const BundleName = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/),
)

// A bundle for Amp workload tokens. Every claim must match exactly. user_id
// and project_id are required, so a policy can never admit every Amp user or
// every project, and token_use must be "exchanged".
export const AmpPolicy = Schema.Struct({
  issuer: Schema.Literal("amp"),
  claims: Schema.Struct({
    user_id: Schema.NonEmptyString,
    project_id: Schema.NonEmptyString,
    token_use: Schema.Literal("exchanged"),
  }),
})
export type AmpPolicy = typeof AmpPolicy.Type

export const Policies = Schema.Record(BundleName, AmpPolicy)
export type Policies = typeof Policies.Encoded

// Unknown keys are errors, not ignored: a misspelt claim must not silently
// drop a check and widen access.
export const decodePolicies = Schema.decodeUnknownEffect(Policies, { onExcessProperty: "error" })
