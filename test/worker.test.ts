import { afterAll, expect, test } from "bun:test"
import { Glob } from "bun"
import { Effect, Layer } from "effect"
import { Miniflare, Response as MiniflareResponse } from "miniflare"
import { statSync } from "node:fs"
import { BrokerError, run } from "../client/broker-run"
import { importMasterKey, MasterKeys } from "../src/crypto"
import { Db, setSecret } from "../src/store"
import { AMP_ISSUER } from "../src/token"
import { AUDIENCE, jwk, sign, TEST_POLICIES, validClaims } from "./issuer"
import { applyMigrations } from "./miniflare"

// End to end: the built Worker running in workerd, called by the client.
// Amp's JWKS is served from the test issuer by intercepting the Worker's
// outbound fetch.

const out = ".cloudflare/output/v1/workers/default"
const mtime = (path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0
const newestSource = Math.max(
  ...[...new Glob("src/**/*.{ts,tsx}").scanSync()].map(mtime),
  mtime("cloudflare.config.ts"),
)
if (mtime(`${out}/bundle/index.js`) < newestSource) {
  const build = Bun.spawnSync(["bunx", "cf", "build"], { env: { ...process.env, CF_QUIET: "1" } })
  if (build.exitCode !== 0) throw new Error(`cf build failed\n${build.stderr.toString()}`)
}

const built = (await Bun.file(`${out}/worker.config.json`).json()) as {
  compatibilityDate: string
  compatibilityFlags: Array<string>
}
const modules: Record<string, { type: "esm"; contents: string }> = {}
for (const file of new Glob("**/*.js").scanSync(`${out}/bundle`)) {
  modules[file] = { type: "esm", contents: await Bun.file(`${out}/bundle/${file}`).text() }
}

const masterKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const mf = new Miniflare({
  workers: [
    {
      config: {
        name: "portona",
        compatibilityDate: built.compatibilityDate,
        compatibilityFlags: built.compatibilityFlags,
        manifest: { mainModule: "index.js", modules },
        env: {
          DB: { type: "d1" },
          BACKUPS: { type: "r2" },
          BROKER_AUDIENCE: { type: "text", value: AUDIENCE },
          BROKER_MASTER_KEY: { type: "text", value: masterKey },
          PORTONA_POLICIES: { type: "json", value: TEST_POLICIES },
          EXCHANGE_RATE_LIMIT: {
            type: "rate-limit",
            namespace: "1",
            simple: { limit: 100, period: 60 },
          },
        },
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
afterAll(() => mf.dispose())

const db = await mf.getD1Database("DB")
await applyMigrations(db)
await Effect.runPromise(
  setSecret({ bundle: "acme/sync", name: "EMDASH_TOKEN", value: "emdash-1", actor: "seed" }).pipe(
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
const url = String(await mf.ready)

const mintToken =
  (overrides: Record<string, unknown> = {}) =>
  async (audience: string) =>
    sign({ ...validClaims(Date.now()), aud: audience, ...overrides })

// Exits 7 only if the secret reached the command's environment.
const checkSecret = ["bun", "-e", "process.exit(process.env.EMDASH_TOKEN === 'emdash-1' ? 7 : 1)"]

test("the client runs a command with the bundle's secrets and passes its exit code through", async () => {
  const code = await run({
    url,
    audience: AUDIENCE,
    bundle: "acme/sync",
    command: checkSecret,
    mintToken: mintToken(),
  })
  expect(code).toBe(7)
})

test("the client stops without running the command when Portona refuses", async () => {
  const attempt = run({
    url,
    audience: AUDIENCE,
    bundle: "acme/sync",
    command: ["bun", "-e", "process.exit(9)"],
    mintToken: mintToken({ project_id: "another-project" }),
  })
  await expect(attempt).rejects.toThrow(
    new BrokerError("Portona refused acme/sync: HTTP 403 refused"),
  )
})
