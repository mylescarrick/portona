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

// A bundle for GitHub Actions jobs. Every claim must match exactly: the
// repository and its owner by immutable ID, the branch, the GitHub
// environment, the calling workflow file at that ref, and the event. Pull
// request events can never match, and jobs in reusable workflows are refused
// before any policy runs (see src/token.ts). GitHub's own branch protection
// and environment reviewers are the deployment's to configure.
export const GitHubActionsPolicy = Schema.Struct({
  issuer: Schema.Literal("github-actions"),
  claims: Schema.Struct({
    repository_owner_id: Schema.NonEmptyString,
    repository_id: Schema.NonEmptyString,
    ref: Schema.NonEmptyString,
    environment: Schema.NonEmptyString,
    workflow_ref: Schema.NonEmptyString,
    event_name: Schema.Literals(["push", "workflow_dispatch"]),
  }),
})

export const Policy = Schema.Union([AmpPolicy, GitHubActionsPolicy])
export type Policy = typeof Policy.Type

export const Policies = Schema.Record(BundleName, Policy)
export type Policies = typeof Policies.Encoded

// Unknown keys are errors, not ignored: a misspelt claim must not silently
// drop a check and widen access.
export const decodePolicies = Schema.decodeUnknownEffect(Policies, { onExcessProperty: "error" })

// Who may use the admin pages, passed as the PORTONA_ADMIN JSON binding.
// Cloudflare Access protects /admin*, and the Worker verifies Access's token
// itself: its signature against the team's keys, the application's audience
// tag, and that its email is listed here. Without this binding the admin
// pages are off.
export const AdminConfig = Schema.Struct({
  // Such as "https://example.cloudflareaccess.com".
  teamDomain: Schema.String.check(
    Schema.isPattern(/^https:\/\/[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/),
  ),
  // The Access application's audience (AUD) tag.
  audience: Schema.NonEmptyString,
  // Lowercase addresses.
  emails: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[^\sA-Z@]+@[^\sA-Z@]+$/))),
})
export type AdminConfig = typeof AdminConfig.Encoded

export const decodeAdminConfig = Schema.decodeUnknownEffect(AdminConfig, {
  onExcessProperty: "error",
})
