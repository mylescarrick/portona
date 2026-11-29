import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { decodeAccess, decodePolicies } from "../src/config"
import { loadAccess } from "../src/policies"
import { effect } from "./effect"
import { TEST_ACCESS, TEST_POLICIES } from "./issuer"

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

const access = TEST_ACCESS
const grant = access.grants["amp-dev-twilio"]
const rejectsAccess = (value: unknown) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(decodeAccess(value))
    expect(error._tag).toBe("SchemaError")
  })

effect(
  "a valid access configuration decodes",
  () => Effect.asVoid(decodeAccess(access)),
  Layer.empty,
)

effect(
  "environment IDs are unique, and every grant names a configured environment by a valid ID",
  () =>
    Effect.gen(function* () {
      yield* rejectsAccess({
        ...access,
        environments: { ...access.environments, "webapp/qa": { id: "env_webappstaging1" } },
      })
      yield* rejectsAccess({ ...access, grants: { qa: { ...grant, environment: "webapp/qa" } } })
      for (const id of ["Upper", "-lead", "has space", "policy:acme/sync"]) {
        yield* rejectsAccess({ ...access, grants: { [id]: grant } })
      }
    }),
  Layer.empty,
)

effect(
  "a name in both PORTONA_POLICIES and PORTONA_ACCESS is refused, so its old grant can't linger",
  () =>
    Effect.gen(function* () {
      const withSync = {
        ...access,
        environments: { ...access.environments, "acme/sync": { id: "env_acmesync1" } },
      }
      // The same configuration decodes on its own, so the refusal comes from the overlap.
      yield* loadAccess(undefined, withSync)
      const error = yield* Effect.flip(loadAccess(TEST_POLICIES, withSync))
      expect(error._tag).toBe("InvalidAccess")
      expect(error.message).toContain("acme/sync")
    }),
  Layer.empty,
)

effect(
  "a production environment must be protected",
  () =>
    Effect.gen(function* () {
      const environments = { "webapp/production": { id: "env_webappprod1" } }
      yield* rejectsAccess({ environments, grants: {} })
      yield* rejectsAccess({
        environments: { "webapp/production": { id: "env_webappprod1", protected: false } },
        grants: {},
      })
    }),
  Layer.empty,
)

effect(
  "a grant needs a note, a known permission and valid names, and nothing unknown",
  () =>
    Effect.gen(function* () {
      const { note: _, ...withoutNote } = grant
      for (const bad of [
        withoutNote,
        { ...grant, note: "" },
        { ...grant, permission: "write" },
        { ...grant, names: [] },
        { ...grant, names: ["lower"] },
        { ...grant, name: ["TWILIO_SID"] },
        { ...grant, id: "amp-dev-twilio" },
        { ...grant, principal: { ...grant.principal, claims: { user_id: "u" } } },
      ]) {
        yield* rejectsAccess({ ...access, grants: { bad } })
      }
    }),
  Layer.empty,
)

effect(
  "a grant expires at a full UTC instant, never a local time or an impossible date",
  () =>
    Effect.gen(function* () {
      for (const expires of [
        "2027-03-31",
        "2027-03-31T00:00:00",
        "2027-03-31T00:00:00+11:00",
        "2027-02-30T00:00:00Z",
        "2027-13-01T00:00:00Z",
      ]) {
        yield* rejectsAccess({ ...access, grants: { g: { ...grant, expires } } })
      }
      yield* decodeAccess({
        ...access,
        grants: { g: { ...grant, expires: "2027-03-31T13:00:00.000Z" } },
      })
    }),
  Layer.empty,
)
