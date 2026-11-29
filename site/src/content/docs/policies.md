---
title: Policies
description: The policy schema that decides which workload gets which bundle.
---

A policy names a bundle and the exact token claims that may fetch it. Policies live in your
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
} satisfies Policies
```

## Rules

- **Bundle names** are namespaced by owner: lowercase letters, digits and hyphens, as
  `owner/name`.
- **Every claim must match exactly.** `user_id` and `project_id` are required, so a policy can never
  admit every Amp user or every project. `token_use` must be `exchanged`.
- **Immutable ids only.** Policies never match on `email` or `workspace_id`, which can change or be
  shared.
- **Strict decoding.** An unknown key is an error, not ignored, so a misspelt claim fails the build
  instead of silently dropping a check. `bun check` catches it in the editor, `portona-assemble`
  refuses it at build time, and the Worker refuses every exchange if its policies don't decode.
- **Same refusal for everything.** An unknown bundle and a claim mismatch get the identical 403.

Policies change only through a reviewed commit and a deploy, never from the admin page.
