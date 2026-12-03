#!/usr/bin/env bun
// Smoke-tests a packed release the way a deployment uses it: installs the
// tarball into a scratch deployment repository, assembles each mode of a
// synthetic cloudflare.config.ts with portona-assemble, checks what each mode
// got, then runs the assembled staging Worker in workerd for /healthz and one
// exchange. release.yml runs it before publishing.
//
//   bun run build:release && bun pm pack
//   bun scripts/release-smoke.ts portona-<version>.tgz
import { Glob } from "bun"
import { Effect, Layer } from "effect"
import { Miniflare, Response as MiniflareResponse } from "miniflare"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import packageJson from "../package.json" with { type: "json" }
import { importMasterKey, MasterKeys } from "../src/crypto"
import { Db, setSecret } from "../src/store"
import { AMP_ISSUER } from "../src/token"
import { jwk, sign, TEST_ACCESS, TEST_POLICIES, validClaims } from "../test/issuer"

const tarball = process.argv[2]
if (!tarball || process.argv.includes("--help")) {
  console.error("usage: bun scripts/release-smoke.ts <portona-x.y.z.tgz>")
  process.exit(64)
}

const fail = (message: string): never => {
  console.error(`release-smoke: ${message}`)
  process.exit(1)
}
const check = (ok: boolean, message: string, detail = "") => {
  if (!ok) fail(detail ? `${message}\n${detail}` : message)
  console.log(`ok: ${message}`)
}
const run = (cmd: Array<string>, cwd: string) => {
  const result = Bun.spawnSync(cmd, { cwd, env: { ...process.env, CF_QUIET: "1" } })
  return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() }
}

const dir = await mkdtemp(join(tmpdir(), "portona-release-smoke-"))
try {
  // A deployment repository, as the README describes one.
  await Bun.write(
    join(dir, "package.json"),
    JSON.stringify({
      name: "portona-smoke-deployment",
      private: true,
      type: "module",
      dependencies: {
        portona: `file:${resolve(tarball)}`,
        cf: packageJson.devDependencies.cf,
        alchemy: packageJson.devDependencies.alchemy,
        "@alchemy.run/cloudflare": packageJson.devDependencies["@alchemy.run/cloudflare"],
        "@effect/platform-node": packageJson.devDependencies["@effect/platform-node"],
      },
    }),
  )
  await Bun.write(
    join(dir, "cloudflare.config.ts"),
    `import { bindings, defineConfig, triggers } from "cf/config"
import type { Access, AdminConfig, Policies } from "portona/config"

const policies = ${JSON.stringify(TEST_POLICIES)} satisfies Policies
const access = ${JSON.stringify(TEST_ACCESS)} satisfies Access

export default defineConfig(({ mode }) => ({
  worker: {
    name: mode === "staging" ? "smoke-staging" : "smoke",
    compatibilityDate: "2025-01-01",
    triggers: [triggers.scheduled({ schedule: "17 3 * * *" })],
    env: {
      DB: bindings.d1({ name: \`smoke-\${mode}\` }),
      BACKUPS: bindings.r2({ name: \`smoke-\${mode}-backups\` }),
      BROKER_AUDIENCE: bindings.text(\`urn:smoke:\${mode}\`),
      BROKER_MASTER_KEY: bindings.secret(),
      EXCHANGE_RATE_LIMIT: bindings.rateLimit({ namespace: "1", simple: { limit: 30, period: 60 } }),
      PORTONA_POLICIES: bindings.json(
        mode === "invalid"
          ? { "acme/sync": { ...policies["acme/sync"], claims: { projectid: "x" } } }
          : policies,
      ),
      // Production uses PORTONA_POLICIES alone, as a deployment from before
      // 0.4 does; staging adds environments and grants.
      ...(mode === "staging" ? { PORTONA_ACCESS: bindings.json(access) } : {}),
      ...(mode === "staging"
        ? {
            PORTONA_ADMIN: bindings.json({
              teamDomain: "https://smoke.cloudflareaccess.com",
              audience: "smoke-aud",
              emails: ["admin@smoke.test"],
            } satisfies AdminConfig),
          }
        : {}),
    },
  },
}))
`,
  )
  const install = run(["bun", "install"], dir)
  check(install.code === 0, `installed ${tarball}`, install.output)

  const pkg = join(dir, "node_modules/portona")
  check(
    [...new Glob("migrations/*.sql").scanSync(pkg)].length > 0,
    "the release ships its migrations",
  )
  const prebuilt = join(pkg, "dist/worker")
  const out = join(dir, ".cloudflare/output/v1/workers/default")
  const prebuiltConfig = (await Bun.file(join(prebuilt, "worker.config.json")).json()) as {
    compatibilityDate: string
  }
  const files = (root: string) => [...new Glob("**/*").scanSync(root)].sort()

  type Assembled = {
    name: string
    compatibilityDate: string
    compatibilityFlags: Array<string>
    env: Record<string, { type: string; value?: unknown; name?: string }>
  }
  const assembled: Record<string, Assembled> = {}
  for (const mode of ["production", "staging"]) {
    const result = run(["bunx", "portona-assemble", "--mode", mode], dir)
    check(result.code === 0, `assembled mode ${mode}`, result.output)
    const config = (await Bun.file(join(out, "worker.config.json")).json()) as Assembled
    assembled[mode] = config
    check(
      config.name === (mode === "staging" ? "smoke-staging" : "smoke") &&
        config.env.DB?.name === `smoke-${mode}` &&
        config.env.BROKER_AUDIENCE?.value === `urn:smoke:${mode}` &&
        "PORTONA_ADMIN" in config.env === (mode === "staging") &&
        "PORTONA_ACCESS" in config.env === (mode === "staging"),
      `mode ${mode} has its own name and bindings`,
    )
    check(
      config.compatibilityDate === prebuiltConfig.compatibilityDate,
      `mode ${mode} keeps the prebuilt compatibility date`,
    )
    check(
      JSON.stringify(files(join(out, "bundle"))) ===
        JSON.stringify(files(join(prebuilt, "bundle"))) && files(join(out, "assets")).length > 0,
      `mode ${mode} ships the prebuilt bundle and its assets`,
    )
  }

  const retire = run(["bunx", "portona-ledger", "retire", "acme/app", "--by", "smoke"], dir)
  check(
    retire.code === 0 && retire.output.includes("update environments set retired_at"),
    "portona-ledger writes a retire batch",
    retire.output,
  )

  const keys = run(["bunx", "portona-keys"], dir)
  check(
    keys.code === 64 && keys.output.includes("portona-keys <subcommand>"),
    "the release ships portona-keys",
    keys.output,
  )

  // The admin page's browser bundle ships, without Effect UI's DevTools,
  // whose message log and MCP server could drive the page.
  const adminUi = [...new Glob("assets/admin-ui/*.js").scanSync(prebuilt)]
  check(adminUi.includes("assets/admin-ui/app.js"), "the release ships the admin page's app")
  const devtools = adminUi.filter((file) =>
    // Set only by @effect/ui-devtools' in-page layer; effect/ui itself
    // mentions plain `data-effect-ui-devtools`.
    readFileSync(join(prebuilt, file), "utf8").includes("effect-ui-devtools-highlight"),
  )
  check(
    devtools.length === 0,
    "the admin page ships without Effect UI DevTools",
    devtools.join(", "),
  )

  // portona/stack, declared as a deployment's alchemy.run.ts would, without
  // planning: it must deploy the release's own bundle, assets and migrations.
  await Bun.write(
    join(dir, "declare.ts"),
    `import { Stack } from "alchemy"
import { Effect } from "effect"
import { Portona } from "portona/stack"
const resources: Record<string, any> = {}
await Effect.runPromise(
  (Portona({
    name: "smoke",
    audience: "urn:smoke",
    access: ${JSON.stringify(TEST_ACCESS)},
    rateLimit: { namespaceId: 1 },
  }) as any).pipe(
    Effect.provideService(Stack, { name: "smoke", stage: "smoke", resources, bindings: {}, actions: {} }),
  ),
)
const worker = resources.Worker.Props
console.log(JSON.stringify({
  main: worker.main,
  assets: worker.assets,
  migrations: resources.Database.Props.migrations.dir,
  date: worker.compatibility.date,
}))
`,
  )
  const declared = run(["bun", "declare.ts"], dir)
  check(declared.code === 0, "portona/stack declares a stage", declared.output)
  const stack = JSON.parse(declared.output.trim().split("\n").pop()!) as {
    main: string
    assets: string
    migrations: string
    date: string
  }
  check(
    resolve(dir, stack.main) === join(prebuilt, "bundle/index.js") &&
      resolve(dir, stack.assets) === join(prebuilt, "assets") &&
      resolve(dir, stack.migrations) === join(pkg, "migrations") &&
      stack.date === prebuiltConfig.compatibilityDate,
    "portona/stack deploys the release's bundle, assets and migrations",
    declared.output,
  )

  const invalid = run(["bunx", "portona-assemble", "--mode", "invalid"], dir)
  check(
    invalid.code !== 0 && invalid.output.includes("invalid access configuration"),
    "a misspelt policy claim stops portona-assemble",
  )

  // The staging Worker as assembled, in workerd, with its own bindings.
  const { env } = assembled.staging
  const masterKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  const modules: Record<string, { type: "esm"; contents: string }> = {}
  for (const file of new Glob("**/*.js").scanSync(join(out, "bundle"))) {
    modules[file] = { type: "esm", contents: await Bun.file(join(out, "bundle", file)).text() }
  }
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "smoke",
          compatibilityDate: assembled.staging.compatibilityDate,
          compatibilityFlags: assembled.staging.compatibilityFlags,
          manifest: { mainModule: "index.js", modules },
          env: {
            ...env,
            BROKER_MASTER_KEY: { type: "text", value: masterKey },
          } as never,
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: (request) =>
              request.url === `${AMP_ISSUER}/jwks.json`
                ? MiniflareResponse.json({ keys: [jwk] })
                : new MiniflareResponse("not found", { status: 404 }),
          },
        },
      },
    ],
  })
  try {
    const db = await mf.getD1Database("DB")
    // The migrations the release ships, as a deployment applies them.
    for (const file of [...new Glob("migrations/*.sql").scanSync(pkg)].sort()) {
      const sql = (await Bun.file(join(pkg, file)).text()).replace(/--.*$/gm, "")
      await db.batch(
        sql
          .split(";")
          .filter((s) => s.trim())
          .map((s) => db.prepare(s)),
      )
    }
    await Effect.runPromise(
      Effect.andThen(
        setSecret({ bundle: "acme/sync", name: "SMOKE", value: "smoke-1", actor: "smoke" }),
        setSecret({ bundle: "webapp/staging", name: "TWILIO_SID", value: "sid-1", actor: "smoke" }),
      ).pipe(
        Effect.provide(
          Layer.merge(
            Layer.succeed(Db, db),
            Layer.effect(
              MasterKeys,
              Effect.map(importMasterKey(masterKey), (current) => ({ current })),
            ),
          ),
        ),
      ),
    )
    const url = await mf.ready
    check((await fetch(new URL("/healthz", url))).status === 200, "/healthz answers 200")
    const exchange = async (body: unknown) => {
      const token = await sign({ ...validClaims(Date.now()), aud: "urn:smoke:staging" })
      const response = await fetch(new URL("/v1/exchange", url), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      const json = await response.json<{ secrets?: Record<string, string> }>()
      return { status: response.status, secrets: json.secrets }
    }
    const legacy = await exchange({ bundle: "acme/sync" })
    check(
      legacy.status === 200 && legacy.secrets?.SMOKE === "smoke-1",
      "the assembled Worker grants an exchange its policy allows",
    )
    const granted = await exchange({ environment: "webapp/staging", names: ["TWILIO_SID"] })
    check(
      granted.status === 200 && granted.secrets?.TWILIO_SID === "sid-1",
      "the assembled Worker grants a named secret its PORTONA_ACCESS grant allows",
    )
  } finally {
    await mf.dispose()
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
