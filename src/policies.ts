import { Context } from "effect"
import type { AmpPolicy } from "./config"
import type { AmpClaims } from "./token"

// The validated policies of this deployment, keyed by bundle. Policies change
// only through a reviewed commit and a deploy of the deployment repository,
// never from the admin pages. The issuer and audience are checked for every
// token before a policy runs.
export class Policies extends Context.Service<Policies, Readonly<Record<string, AmpPolicy>>>()(
  "portona/Policies",
) {}

export const policyFor = (policies: Policies["Service"], bundle: string) =>
  Object.hasOwn(policies, bundle) ? policies[bundle] : undefined

// The first claim the token fails to match, or undefined when it matches.
export const mismatchedClaim = (policy: AmpPolicy, claims: AmpClaims) =>
  Object.entries(policy.claims).find(
    ([name, value]) => claims[name as keyof AmpPolicy["claims"]] !== value,
  )?.[0]
