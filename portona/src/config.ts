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

// A policy is a principal: an issuer and the claims its tokens must match.
export const Policy = Schema.Union([AmpPolicy, GitHubActionsPolicy])
export type Policy = typeof Policy.Type

// PORTONA_POLICIES, the original form: each bundle admits one principal to all
// its secrets. Each policy works as an environment-wide grant with the ID
// "policy:<bundle>" (see src/policies.ts).
export const Policies = Schema.Record(BundleName, Policy)
export type Policies = typeof Policies.Encoded

// Unknown keys are errors, not ignored: a misspelt claim must not silently
// drop a check and widen access.
export const decodePolicies = Schema.decodeUnknownEffect(Policies, { onExcessProperty: "error" })

// Secrets become environment variables, so their names must be valid ones.
export const SecretName = Schema.String.check(Schema.isPattern(/^[A-Z_][A-Z0-9_]{0,127}$/))

// An environment's immutable ID, such as "env_7f3a9c21d04b": generate one when
// the environment is created and never reuse it, even for an environment
// recreated under the same name.
export const EnvironmentId = Schema.String.check(Schema.isPattern(/^env_[a-z0-9]{8,32}$/))

// A grant's stable ID, recorded in the audit log. Never reuse one for a
// different grant.
export const GrantId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/))

// A UTC instant written in full, such as "2027-03-31T00:00:00Z".
export const IsoInstant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/),
  Schema.makeFilter(
    (s: string) => {
      const date = new Date(s)
      // Rejects dates that roll over, such as February 30th.
      return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === s.slice(0, 19)
    },
    { expected: "a valid UTC instant" },
  ),
)

export const Environment = Schema.Struct({
  id: EnvironmentId,
  // Required for names ending in "/production". Reserved for later
  // milestones, where it keeps an environment's grants git-only.
  protected: Schema.optionalKey(Schema.Boolean),
})

// A workload's permission to fetch an environment's secrets: all of them, or
// only `names`. Grants add up, and nothing narrows another grant.
export const Grant = Schema.Struct({
  environment: BundleName,
  principal: Policy,
  permission: Schema.Literal("fetch"),
  names: Schema.optionalKey(Schema.NonEmptyArray(SecretName)),
  // From this instant the grant admits nothing.
  expires: Schema.optionalKey(IsoInstant),
  // Why it exists, for access reviews.
  note: Schema.NonEmptyString,
})
export type Grant = typeof Grant.Type & { readonly id: string }

const duplicates = (values: ReadonlyArray<string>) => [
  ...new Set(values.filter((value, i) => values.indexOf(value) !== i)),
]

// PORTONA_ACCESS: environments, keyed by "app/environment", and the grants to
// them, keyed by grant ID.
export const Access = Schema.Struct({
  environments: Schema.Record(BundleName, Environment),
  grants: Schema.Record(GrantId, Grant),
}).check(
  Schema.makeFilter((access) => {
    const issues: Array<string> = []
    const ids = Object.values(access.environments).map((e) => e.id)
    for (const id of duplicates(ids)) issues.push(`environment ID ${id} is used twice`)
    for (const [name, environment] of Object.entries(access.environments)) {
      if (name.endsWith("/production") && environment.protected !== true) {
        issues.push(`${name} must be protected: true`)
      }
    }
    for (const [id, grant] of Object.entries(access.grants)) {
      if (!Object.hasOwn(access.environments, grant.environment)) {
        issues.push(`grant ${id} names unknown environment ${grant.environment}`)
      }
    }
    return issues
  }),
)
export type Access = typeof Access.Encoded

export const decodeAccess = Schema.decodeUnknownEffect(Access, { onExcessProperty: "error" })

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
