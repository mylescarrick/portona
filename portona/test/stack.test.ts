import { expect, test } from "bun:test"
import { Stack } from "alchemy"
import { Effect, Exit, Redacted } from "effect"
import { join, resolve } from "node:path"
import { Portona, type PortonaProps } from "../src/stack"
import { TEST_ACCESS } from "./issuer"

// The Alchemy stack a deployment declares with `portona/stack`, checked from
// its declarations alone: no plan, no credentials, no Cloudflare. Deploying
// it is checked on staging.

type Declared = {
  readonly Type: string
  readonly RemovalPolicy: string
  readonly Props: Record<string, unknown>
}

const release = join(import.meta.dir, "fixtures", "release")
const props: PortonaProps = {
  name: "portona-test",
  audience: "urn:portona:test",
  access: TEST_ACCESS,
  rateLimit: { namespaceId: 1999 },
  admin: {
    host: "portona-test.example.workers.dev",
    teamDomain: "https://example.cloudflareaccess.com",
    emails: ["admin@example.com"],
  },
  release,
}

// Declaring resources needs only the stack. The providers Alchemy adds to
// plan and deploy, which the types ask for, are never called here.
const declare = async (declared: PortonaProps = props) => {
  const resources: Record<string, Declared> = {}
  const exit = await Effect.runPromiseExit(
    (Portona(declared) as unknown as Effect.Effect<unknown, unknown, Stack>).pipe(
      Effect.provideService(Stack, {
        name: "portona",
        stage: "test",
        resources: resources as never,
        bindings: {},
        actions: {},
      }),
    ),
  )
  return { exit, resources }
}

test("deploys the released Worker unchanged, and protects it, the database and the backups", async () => {
  const { exit, resources } = await declare()
  expect(Exit.isSuccess(exit)).toBe(true)
  const worker = resources["Worker"]
  expect(worker.Type).toBe("Cloudflare.Worker")
  // The Worker holds the keys as secrets: deleting or replacing it would
  // lose them.
  expect(worker.RemovalPolicy).toBe("protect")
  expect(resources["Database"]).toMatchObject({
    Type: "Cloudflare.D1Database",
    RemovalPolicy: "protect",
  })
  expect(resources["Backups"]).toMatchObject({
    Type: "Cloudflare.R2.Bucket",
    RemovalPolicy: "protect",
  })
  expect(worker.Props).toMatchObject({
    bundle: false,
    compatibility: { date: "2026-01-02", flags: ["nodejs_compat", "fixture_flag"] },
    crons: ["17 3 * * *"],
    workersDev: { enabled: true, previewsEnabled: false },
  })
  // Alchemy records the path relative to the working directory.
  expect(resolve(String(worker.Props["main"]))).toBe(join(release, "bundle", "index.js"))

  // Access covers the admin pages only: the exchange stays public.
  expect(worker.Props["access"]).toBeUndefined()
  expect(resources["Admin"].Props).toMatchObject({
    type: "self_hosted",
    domain: "portona-test.example.workers.dev/admin",
  })
  expect(resources["Admin"].Props["destinations"]).toBeUndefined()
})

test("never binds a key, and binds maintenance only when asked", async () => {
  const env = async (maintenance?: boolean) =>
    (await declare({ ...props, ...(maintenance !== undefined && { maintenance }) })).resources[
      "Worker"
    ].Props["env"] as Record<string, unknown>

  const open = await env()
  // Keys are set outside any deploy tool, so they never reach its state.
  expect(Object.keys(open).sort()).toEqual([
    "BACKUPS",
    "BROKER_AUDIENCE",
    "DB",
    "EXCHANGE_RATE_LIMIT",
    "PORTONA_ACCESS",
    "PORTONA_ADMIN",
  ])
  expect(Object.values(open).some((value) => Redacted.isRedacted(value))).toBe(false)
  expect(open["PORTONA_ACCESS"]).toEqual(TEST_ACCESS)

  expect((await env(true))["PORTONA_MAINTENANCE"]).toBe("on")
  expect(await env(false)).not.toHaveProperty("PORTONA_MAINTENANCE")
})

test("refuses at plan time a configuration the Worker would refuse", async () => {
  const misspelt = {
    ...TEST_ACCESS,
    grants: {
      ...TEST_ACCESS.grants,
      extra: { ...Object.values(TEST_ACCESS.grants)[0], notes: "x" },
    },
  }
  const { access: _, ...noAccess } = props
  // Each differs from the props the first test declares by one field.
  const refused = [
    await declare({ ...props, access: misspelt }),
    await declare(noAccess),
    await declare({ ...props, admin: { ...props.admin!, teamDomain: "not a url" } }),
  ]
  for (const { exit, resources } of refused) {
    expect(Exit.isFailure(exit)).toBe(true)
    expect(Object.keys(resources)).toEqual([])
  }
})
