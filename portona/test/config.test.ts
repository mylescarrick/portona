import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { decodeAccess } from "../src/config"
import { effect } from "./effect"
import { TEST_ACCESS } from "./issuer"

const access = TEST_ACCESS
const grant = access.grants["amp-dev-twilio"]
const rejectsAccess = (value: unknown) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(decodeAccess(value))
    expect(error._tag).toBe("SchemaError")
  })

// A grant's principal says which tokens it admits; each issuer's must pin
// the claims of its profile.
const amp = access.grants["amp-sync"]
const github = access.grants["gh-deploy"]
const claims = amp.principal.claims
const rejects = (g: object) => rejectsAccess({ ...access, grants: { g } })
const withPrincipal = (base: typeof amp | typeof github, principal: object) => ({
  ...base,
  principal,
})

effect(
  "a misspelt claim is an error, not an ignored check",
  () => rejects(withPrincipal(amp, { issuer: "amp", claims: { ...claims, projectid: "other" } })),
  Layer.empty,
)

effect(
  "an Amp principal must name both the user and the project",
  () =>
    Effect.gen(function* () {
      yield* rejects(withPrincipal(amp, { issuer: "amp", claims: { user_id: "u" } }))
      yield* rejects(withPrincipal(amp, { issuer: "amp", claims: { project_id: "p" } }))
    }),
  Layer.empty,
)

effect(
  "an Amp principal must require token_use to be exchanged",
  () =>
    Effect.gen(function* () {
      const { token_use: _, ...withoutTokenUse } = claims
      yield* rejects(withPrincipal(amp, { issuer: "amp", claims: withoutTokenUse }))
      yield* rejects(withPrincipal(amp, { issuer: "amp", claims: { ...claims, token_use: "id" } }))
    }),
  Layer.empty,
)

effect(
  "environment names are namespaced by app",
  () => rejectsAccess({ environments: { sync: { id: "env_syncsync1" } }, grants: {} }),
  Layer.empty,
)

effect(
  "a GitHub Actions principal must pin every claim of its profile",
  () =>
    Effect.gen(function* () {
      for (const name of Object.keys(github.principal.claims)) {
        const { [name as keyof typeof github.principal.claims]: _, ...rest } =
          github.principal.claims
        yield* rejects(withPrincipal(github, { ...github.principal, claims: rest }))
      }
    }),
  Layer.empty,
)

effect(
  "a GitHub Actions principal can only admit push and workflow_dispatch events",
  () =>
    Effect.gen(function* () {
      const event = (event_name: string) =>
        withPrincipal(github, {
          ...github.principal,
          claims: { ...github.principal.claims, event_name },
        })
      for (const event_name of ["pull_request", "pull_request_target", "workflow_run", ""]) {
        yield* rejects(event(event_name))
      }
      yield* decodeAccess({ ...access, grants: { g: event("workflow_dispatch") } })
    }),
  Layer.empty,
)

effect(
  "a misspelt GitHub claim, or another issuer's claim, is an error",
  () =>
    Effect.gen(function* () {
      const p = github.principal
      yield* rejects(withPrincipal(github, { ...p, claims: { ...p.claims, repositoryid: "2002" } }))
      yield* rejects(withPrincipal(github, { ...p, claims: { ...p.claims, ...claims } }))
      yield* rejects(withPrincipal(github, { ...p, issuer: "vercel" }))
    }),
  Layer.empty,
)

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
