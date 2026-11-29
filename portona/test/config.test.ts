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
