import { Context } from "effect"
import type { Policy } from "./config"
import type { Claims } from "./token"

// The validated policies of this deployment, keyed by bundle. Policies change
// only through a reviewed commit and a deploy of the deployment repository,
// never from the admin pages. The issuer and audience are checked for every
// token before a policy runs.
export class Policies extends Context.Service<Policies, Readonly<Record<string, Policy>>>()(
  "portona/Policies",
) {}

export const policyFor = (policies: Policies["Service"], bundle: string) =>
  Object.hasOwn(policies, bundle) ? policies[bundle] : undefined

// The first claim the token fails to match, or undefined when it matches. A
// token from another issuer than the policy's never matches.
export const mismatchedClaim = (policy: Policy, claims: Claims) =>
  policy.issuer !== claims.issuer
    ? "issuer"
    : Object.entries(policy.claims).find(([name, value]) => claims[name] !== value)?.[0]
