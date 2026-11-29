---
title: Policies
description: The policy schema that decides which workload gets which bundle.
---

A policy names a bundle, the issuer whose tokens may fetch it, and the exact claims those tokens
must carry. Policies live in your
deployment repository's `policies.ts`, typed against the engine's schema in `portona/config`, and
reach the Worker in the `PORTONA_POLICIES` binding.

```ts
import type { Policies } from "portona/config"

export const policies = {
  "outlearn/sync": {
    issuer: "amp",
    claims: {
      user_id: "user_…",
      project_id: "project-…",
      token_use: "exchanged",
    },
  },
  "outlearn/deploy": {
    issuer: "github-actions",
    claims: {
      repository_owner_id: "1234567",
      repository_id: "89012345",
      ref: "refs/heads/main",
      environment: "staging",
      workflow_ref: "outlearn/webapp/.github/workflows/deploy.yml@refs/heads/main",
      event_name: "push",
    },
  },
} satisfies Policies
```

## Issuers

|               | `amp`                                             | `github-actions`                                                                           |
| ------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Tokens from   | `amp orb id-token` in an Amp orb                  | A GitHub Actions job with `permissions: id-token: write`                                   |
| A policy pins | `user_id`, `project_id`, `token_use: "exchanged"` | `repository_owner_id`, `repository_id`, `ref`, `environment`, `workflow_ref`, `event_name` |

Both issuers' tokens are checked the same way: RS256 only, the issuer's own keys, the deployment's
audience, at most a one-hour lifetime with 60 seconds of skew, and single use. A token from any
other issuer is refused.

### GitHub Actions

- **Every claim is required.** Repository and owner are pinned by immutable ID, so a renamed,
  transferred or re-registered repository doesn't match. Find them with
  `gh api repos/OWNER/REPO --jq '.id, .owner.id'`.
- **`event_name` is `push` or `workflow_dispatch`.** Pull request events, `pull_request_target`
  included, can never match.
- **`workflow_ref` pins the workflow file** at the branch, so another workflow in the same
  repository can't use the bundle.
- **Reusable workflows are refused.** A job whose `job_workflow_ref` differs from its
  `workflow_ref` runs code from another workflow file, so Portona refuses it before any policy runs.
- **Portona can't see your GitHub settings.** Protect the pinned branch, add required reviewers to
  production environments where your plan allows, and give `id-token: write` only to the job that
  needs the secrets. Keep untrusted code, inputs and artifacts out of that job.

## Rules

- **Bundle names** are namespaced by owner: lowercase letters, digits and hyphens, as
  `owner/name`.
- **Every claim must match exactly.** For Amp, `user_id` and `project_id` are required, so a policy
  can never admit every Amp user or every project, and `token_use` must be `exchanged`. A token
  from another issuer than the policy's never matches.
- **Immutable ids only.** Policies never match on `email` or `workspace_id`, which can change or be
  shared.
- **Strict decoding.** An unknown key is an error, not ignored, so a misspelt claim fails the build
  instead of silently dropping a check. `bun check` catches it in the editor, `portona-assemble`
  refuses it at build time, and the Worker refuses every exchange if its policies don't decode.
- **Same refusal for everything.** An unknown bundle and a claim mismatch get the identical 403.

Policies change only through a reviewed commit and a deploy, never from the admin page.
