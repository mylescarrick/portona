import { Context, Effect, Schema } from "effect"
import { decodeAccess, decodePolicies, type Grant, type Policy } from "./config"
import { Refused } from "./refusal"
import type { Claims } from "./token"

// Who may fetch what in this deployment: PORTONA_ACCESS's environments and
// grants, plus PORTONA_POLICIES, where each bundle is an environment with no
// ID and its policy an environment-wide grant "policy:<bundle>". Both change
// only through a reviewed commit and a deploy of the deployment repository,
// never from the admin pages. The issuer and audience are checked for every
// token before a grant runs.
export type EnvironmentInfo = {
  // Null for a bundle from PORTONA_POLICIES.
  readonly id: string | null
  readonly protected: boolean
}

export type AccessConfig = {
  readonly environments: Readonly<Record<string, EnvironmentInfo>>
  readonly grants: ReadonlyArray<Grant>
}

export class Access extends Context.Service<Access, AccessConfig>()("portona/Access") {}

export class InvalidAccess extends Schema.TaggedError<InvalidAccess>()("InvalidAccess", {
  message: Schema.String,
}) {}

// Decodes both bindings strictly; either may be absent. A name may be a
// bundle or a configured environment, not both, so it is never unclear which
// grants apply.
export const loadAccess = Effect.fnUntraced(function* (policies: unknown, access: unknown) {
  const legacy = policies === undefined ? {} : yield* decodePolicies(policies)
  const configured =
    access === undefined ? { environments: {}, grants: {} } : yield* decodeAccess(access)
  const both = Object.keys(legacy).filter((name) => Object.hasOwn(configured.environments, name))
  if (both.length > 0) {
    return yield* new InvalidAccess({
      message: `in both PORTONA_POLICIES and PORTONA_ACCESS: ${both.join(", ")}`,
    })
  }
  const environments: Record<string, EnvironmentInfo> = {}
  for (const name of Object.keys(legacy)) environments[name] = { id: null, protected: false }
  for (const [name, environment] of Object.entries(configured.environments)) {
    environments[name] = { id: environment.id, protected: environment.protected === true }
  }
  const grants: Array<Grant> = [
    ...Object.entries(legacy).map(([bundle, principal]): Grant => ({
      id: `policy:${bundle}`,
      environment: bundle,
      principal,
      permission: "fetch",
      note: "PORTONA_POLICIES",
    })),
    ...Object.entries(configured.grants).map(([id, grant]): Grant => ({ ...grant, id })),
  ]
  return { environments, grants } satisfies AccessConfig
})

export const environmentFor = (access: AccessConfig, name: string) =>
  Object.hasOwn(access.environments, name) ? access.environments[name] : undefined

// The first claim the token fails to match, or undefined when it matches. A
// token from another issuer than the principal's never matches.
export const mismatchedClaim = (principal: Policy, claims: Claims) =>
  principal.issuer !== claims.issuer
    ? "issuer"
    : Object.entries(principal.claims).find(([name, value]) => claims[name] !== value)?.[0]

const covers = (grant: Grant, name: string) => !grant.names || grant.names.includes(name)

// Decides a request for `environment`, and for `names` when given, from every
// grant to that environment whose principal the token matches and which has
// not expired. Grants add up: a narrower or expired grant never takes away
// what another allows. With names, each must be covered by some grant; with
// none, a grant must cover the whole environment. Returns the IDs of the
// grants that allowed it.
export const allowedBy = (
  grants: ReadonlyArray<Grant>,
  environment: string,
  claims: Claims,
  names: ReadonlyArray<string> | undefined,
  nowMs: number,
) =>
  Effect.gen(function* () {
    const candidates = grants.filter((g) => g.environment === environment)
    if (candidates.length === 0) return yield* new Refused({ reason: "no_grant" })
    const matching = candidates.filter((g) => mismatchedClaim(g.principal, claims) === undefined)
    if (matching.length === 0) {
      // One grant names the claim that failed; with several, no one claim is to blame.
      const detail =
        candidates.length === 1 ? mismatchedClaim(candidates[0].principal, claims) : undefined
      return yield* new Refused({ reason: "policy_mismatch", detail })
    }
    const active = matching.filter((g) => !g.expires || Date.parse(g.expires) > nowMs)
    if (active.length === 0) {
      return yield* new Refused({ reason: "grant_expired", detail: matching[0].id })
    }
    if (names === undefined) {
      const wide = active.filter((g) => !g.names)
      if (wide.length === 0) return yield* new Refused({ reason: "names_required" })
      return wide.map((g) => g.id)
    }
    const uncovered = names.find((name) => !active.some((g) => covers(g, name)))
    if (uncovered) return yield* new Refused({ reason: "name_not_granted", detail: uncovered })
    return active.filter((g) => names.some((name) => covers(g, name))).map((g) => g.id)
  })
