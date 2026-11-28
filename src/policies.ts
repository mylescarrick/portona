import type { AmpClaims } from "./token"

// Access policies are code: they change only through a reviewed commit and a
// deploy, never from the admin pages. Match immutable IDs only, never `email`
// or `workspace_id`. The issuer and audience are checked for every token
// before a policy runs.
export type Policy = {
  readonly claims: Partial<Pick<AmpClaims, "user_id" | "project_id" | "token_use">>
}

export const policies: Readonly<Record<string, Policy>> = {
  // mylescarrick/outlearn26: sync-staging-pages in that project's orbs.
  "outlearn-sync": {
    claims: {
      user_id: "user_01JX3S933FGJBRB2AJBAHFQ0DM",
      project_id: "15142db5-3cd4-4b9b-9d5b-feb53660f3ec",
      token_use: "exchanged",
    },
  },
}

// The first claim the token fails to match, or undefined when it matches.
export const mismatchedClaim = (policy: Policy, claims: AmpClaims) =>
  Object.entries(policy.claims).find(
    ([name, value]) => claims[name as keyof Policy["claims"]] !== value,
  )?.[0]
