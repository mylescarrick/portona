#!/usr/bin/env bun
// Assembles a deployable Build Output from this package's prebuilt Worker and
// the cloudflare.config.ts in the current directory. Run it in a deployment
// repository, then deploy with `cf deploy --prebuilt`.
//
//   portona-assemble [--mode <mode>]
//
// The deployment's config supplies the Worker's name, bindings, triggers and
// access configuration (PORTONA_ACCESS, PORTONA_POLICIES or both); the compatibility date and flags come from the prebuilt
// Worker, because its code was bundled for them.
import { resolveAndParseConfig, type ParsedBuildOutputWorkerConfig } from "@cloudflare/config"
import { getWorkerDir, writeRootConfig, writeWorkerConfig } from "@cloudflare/build-output-utils"
import { Effect } from "effect"
import { cp, rm } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { pathToFileURL } from "node:url"
import packageJson from "../package.json" with { type: "json" }
import { decodeAdminConfig } from "../src/config"
import { loadAccess } from "../src/policies"

const { values } = parseArgs({ options: { mode: { type: "string", default: "production" } } })
const buildContext = { mode: values.mode, isPreview: false }
const root = process.cwd()
const prebuilt = join(import.meta.dir, "..", "dist", "worker")

const fail = (message: string): never => {
  console.error(`portona-assemble: ${message}`)
  process.exit(1)
}

const { default: input } = (await import(
  pathToFileURL(join(root, "cloudflare.config.ts")).href
)) as { default: unknown }
const parsed = await resolveAndParseConfig(input, buildContext)
if (!parsed.success) fail(`invalid cloudflare.config.ts\n${parsed.error.message}`)
const { worker, ...settings } = parsed.data!
if (!worker) fail("cloudflare.config.ts defines no worker")

// Checked as the Worker loads them, so a deployment the Worker would refuse
// is never assembled.
const jsonBinding = (name: "PORTONA_POLICIES" | "PORTONA_ACCESS") => {
  const binding = worker!.env?.[name]
  if (binding === undefined) return undefined
  if (binding.type !== "json") fail(`env.${name} must be a bindings.json(...) value`)
  return (binding as { value: unknown }).value
}
const policies = jsonBinding("PORTONA_POLICIES")
const access = jsonBinding("PORTONA_ACCESS")
if (policies === undefined && access === undefined) {
  fail("env needs PORTONA_ACCESS or PORTONA_POLICIES")
}
await Effect.runPromise(loadAccess(policies, access)).catch((error) =>
  fail(`invalid access configuration\n${String(error)}`),
)
const admin = worker!.env?.PORTONA_ADMIN
if (admin === undefined) {
  console.warn("portona-assemble: no PORTONA_ADMIN binding, so the admin pages are off")
} else if (admin.type !== "json") {
  fail("env.PORTONA_ADMIN must be a bindings.json(...) value")
} else {
  await Effect.runPromise(decodeAdminConfig(admin.value)).catch((error) =>
    fail(`invalid PORTONA_ADMIN\n${String(error)}`),
  )
}

const built = (await Bun.file(
  join(prebuilt, "worker.config.json"),
).json()) as ParsedBuildOutputWorkerConfig
await rm(join(root, ".cloudflare", "output"), { recursive: true, force: true })
const dir = getWorkerDir(root)
await cp(join(prebuilt, "bundle"), join(dir, "bundle"), { recursive: true })
await cp(join(prebuilt, "assets"), join(dir, "assets"), { recursive: true })
await writeWorkerConfig({
  root,
  config: {
    ...worker!,
    compatibilityDate: built.compatibilityDate,
    compatibilityFlags: built.compatibilityFlags,
  },
  manifest: built.manifest,
})
await writeRootConfig({
  root,
  settings,
  buildContext,
  producer: { name: "portona-assemble", version: packageJson.version },
})
console.log(`Assembled ${worker!.name} (portona ${packageJson.version}, mode ${values.mode})`)
