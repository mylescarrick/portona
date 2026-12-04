#!/usr/bin/env bun
// Smoke-tests a packed release the way a deployment uses it: installs the
// tarball into a scratch deployment repository, declares a stage with
// portona/stack and checks what it would deploy, then runs the release's
// Worker in workerd with the bindings the stack declares, for /healthz and
// exchanges. release.yml runs it before publishing.
//
//   bun run build:release && bun pm pack
//   bun scripts/release-smoke.ts portona-<version>.tgz
import { Glob } from "bun"
import { Miniflare, Response as MiniflareResponse } from "miniflare"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import packageJson from "../package.json" with { type: "json" }
import { AMP_ISSUER } from "../src/token"
import { jwks, seed, sign, TEST_ACCESS, validClaims } from "../test/issuer"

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
        alchemy: packageJson.devDependencies.alchemy,
        "@alchemy.run/cloudflare": packageJson.devDependencies["@alchemy.run/cloudflare"],
        "@effect/platform-node": packageJson.devDependencies["@effect/platform-node"],
      },
    }),
  )
  const install = run(["bun", "install"], dir)
  check(install.code === 0, `installed ${tarball}`, install.output)

  const pkg = join(dir, "node_modules/portona")
  check(
    [...new Glob("migrations/*.sql").scanSync(pkg)].length > 0,
    "the release ships its migrations",
  )
  const prebuilt = join(pkg, "dist/worker")
  const prebuiltConfig = (await Bun.file(join(prebuilt, "worker.config.json")).json()) as {
    compatibilityDate: string
    compatibilityFlags: Array<string>
  }
  check(
    prebuiltConfig.compatibilityFlags.includes("webcrypto_modern_algorithms"),
    "the release's Worker can verify ML-DSA signatures",
  )
  check(
    !run(["ls", join(pkg, "bin")], dir).output.includes("portona-assemble"),
    "the release no longer ships portona-assemble",
  )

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
    audience: "urn:smoke:staging",
    access: JSON.parse(await Bun.file(process.argv[2]).text()),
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
  flags: worker.compatibility.flags,
  audience: worker.env.BROKER_AUDIENCE,
  access: worker.env.PORTONA_ACCESS,
}))
`,
  )
  await Bun.write(join(dir, "access.json"), JSON.stringify(TEST_ACCESS))
  const declared = run(["bun", "declare.ts", "access.json"], dir)
  check(declared.code === 0, "portona/stack declares a stage", declared.output)
  const stack = JSON.parse(declared.output.trim().split("\n").pop()!) as {
    main: string
    assets: string
    migrations: string
    date: string
    flags: Array<string>
    audience: string
    access: typeof TEST_ACCESS
  }
  check(
    resolve(dir, stack.main) === join(prebuilt, "bundle/index.js") &&
      resolve(dir, stack.assets) === join(prebuilt, "assets") &&
      resolve(dir, stack.migrations) === join(pkg, "migrations") &&
      stack.date === prebuiltConfig.compatibilityDate &&
      JSON.stringify(stack.flags) === JSON.stringify(prebuiltConfig.compatibilityFlags),
    "portona/stack deploys the release's bundle, assets and migrations",
    declared.output,
  )

  const grant = Object.values(TEST_ACCESS.grants)[0]
  await Bun.write(
    join(dir, "invalid.json"),
    JSON.stringify({ ...TEST_ACCESS, grants: { bad: { ...grant, notes: "misspelt" } } }),
  )
  const invalid = run(["bun", "declare.ts", "invalid.json"], dir)
  check(invalid.code !== 0, "portona/stack refuses an access configuration the Worker would")

  // The release's Worker, in workerd, with the bindings the stack declares.
  const wrappingKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  const modules: Record<string, { type: "esm"; contents: string }> = {}
  for (const file of new Glob("**/*.js").scanSync(join(prebuilt, "bundle"))) {
    modules[file] = { type: "esm", contents: await Bun.file(join(prebuilt, "bundle", file)).text() }
  }
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "smoke",
          compatibilityDate: stack.date,
          compatibilityFlags: stack.flags,
          manifest: { mainModule: "index.js", modules },
          env: {
            DB: { type: "d1" },
            BACKUPS: { type: "r2" },
            BROKER_AUDIENCE: { type: "text", value: stack.audience },
            PORTONA_ACCESS: { type: "json", value: stack.access },
            EXCHANGE_RATE_LIMIT: {
              type: "rate-limit",
              namespace: "1",
              simple: { limit: 30, period: 60 },
            },
            PORTONA_WRAPPING_KEY: { type: "text", value: wrappingKey },
          },
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: (request) =>
              request.url === `${AMP_ISSUER}/jwks.json`
                ? MiniflareResponse.json(jwks)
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
    await seed(
      db,
      wrappingKey,
      [
        ["acme/sync", "SMOKE", "smoke-1"],
        ["webapp/staging", "TWILIO_SID", "sid-1"],
      ],
      stack.audience,
    )
    const url = await mf.ready
    check((await fetch(new URL("/healthz", url))).status === 200, "/healthz answers 200")
    const exchange = async (body: unknown, key: "issuer" | "pq" = "issuer") => {
      const token = await sign({ ...validClaims(Date.now()), aud: stack.audience }, { key })
      const response = await fetch(new URL("/v1/exchange", url), {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      })
      const json = await response.json<{ secrets?: Record<string, string> }>()
      return { status: response.status, secrets: json.secrets }
    }
    const whole = await exchange({ environment: "acme/sync" })
    check(
      whole.status === 200 && whole.secrets?.SMOKE === "smoke-1",
      "the Worker grants an environment its grant allows",
    )
    const granted = await exchange({ environment: "webapp/staging", names: ["TWILIO_SID"] })
    check(
      granted.status === 200 && granted.secrets?.TWILIO_SID === "sid-1",
      "the Worker grants a named secret its grant allows",
    )
    const pq = await exchange({ environment: "acme/sync" }, "pq")
    check(
      pq.status === 200 && pq.secrets?.SMOKE === "smoke-1",
      "the Worker accepts an ML-DSA-65 token",
    )
  } finally {
    await mf.dispose()
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
