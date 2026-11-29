import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { decodePolicies } from "../src/config"
import { effect } from "./effect"
import { TEST_POLICIES } from "./issuer"

const claims = TEST_POLICIES["acme/sync"].claims
const rejects = (policies: unknown) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(decodePolicies(policies))
    expect(error._tag).toBe("SchemaError")
  })

effect(
  "a valid policy set decodes",
  () => Effect.asVoid(decodePolicies(TEST_POLICIES)),
  Layer.empty,
)

effect(
  "a misspelt claim is an error, not an ignored check",
  () =>
    rejects({
      "acme/sync": { issuer: "amp", claims: { ...claims, projectid: "other" } },
    }),
  Layer.empty,
)

effect(
  "a policy must name both the user and the project",
  () =>
    Effect.gen(function* () {
      yield* rejects({ "acme/sync": { issuer: "amp", claims: { user_id: "u" } } })
      yield* rejects({ "acme/sync": { issuer: "amp", claims: { project_id: "p" } } })
    }),
  Layer.empty,
)

effect(
  "a policy must require token_use to be exchanged",
  () =>
    Effect.gen(function* () {
      const { token_use: _, ...withoutTokenUse } = claims
      yield* rejects({ "acme/sync": { issuer: "amp", claims: withoutTokenUse } })
      yield* rejects({ "acme/sync": { issuer: "amp", claims: { ...claims, token_use: "id" } } })
    }),
  Layer.empty,
)

effect(
  "bundle names are namespaced by owner",
  () => rejects({ sync: TEST_POLICIES["acme/sync"] }),
  Layer.empty,
)

const github = TEST_POLICIES["acme/deploy"]

effect(
  "a GitHub Actions policy must pin every claim of its profile",
  () =>
    Effect.gen(function* () {
      for (const name of Object.keys(github.claims)) {
        const { [name as keyof typeof github.claims]: _, ...rest } = github.claims
        yield* rejects({ "acme/deploy": { ...github, claims: rest } })
      }
    }),
  Layer.empty,
)

effect(
  "a GitHub Actions policy can only admit push and workflow_dispatch events",
  () =>
    Effect.gen(function* () {
      for (const event_name of ["pull_request", "pull_request_target", "workflow_run", ""]) {
        yield* rejects({ "acme/deploy": { ...github, claims: { ...github.claims, event_name } } })
      }
      yield* decodePolicies({
        "acme/deploy": { ...github, claims: { ...github.claims, event_name: "workflow_dispatch" } },
      })
    }),
  Layer.empty,
)

effect(
  "a misspelt GitHub claim, or another issuer's claim, is an error",
  () =>
    Effect.gen(function* () {
      yield* rejects({
        "acme/deploy": { ...github, claims: { ...github.claims, repositoryid: "2002" } },
      })
      yield* rejects({ "acme/deploy": { ...github, claims: { ...github.claims, ...claims } } })
      yield* rejects({ "acme/deploy": { ...github, issuer: "vercel" } })
    }),
  Layer.empty,
)
