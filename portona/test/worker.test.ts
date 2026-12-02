import { afterAll, expect, test } from "bun:test"
import { Glob } from "bun"
import { Effect, Layer } from "effect"
import { Miniflare, Response as MiniflareResponse } from "miniflare"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { statSync } from "node:fs"
import { join } from "node:path"
import { BrokerError, run } from "../client/broker-run"
import { importMasterKey, MasterKeys } from "../src/crypto"
import { Db, setSecret } from "../src/store"
import { AMP_ISSUER, ISSUERS } from "../src/token"
import {
  AUDIENCE,
  githubClaims,
  jwk,
  sign,
  TEST_ACCESS,
  TEST_POLICIES,
  validClaims,
} from "./issuer"
import { applyMigrations } from "./miniflare"

// End to end: the built Worker running in workerd, called by the client.
// Amp's JWKS is served from the test issuer by intercepting the Worker's
// outbound fetch.

const pkg = join(import.meta.dir, "..")
const out = join(pkg, ".cloudflare/output/v1/workers/default")
const mtime = (path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0
// Every input to `cf build`, including styles and dependency changes.
const newestSource = Math.max(
  ...[...new Glob("src/**/*").scanSync({ cwd: pkg, absolute: true })].map(mtime),
  ...["cloudflare.config.ts", "vite.config.ts", "tsconfig.json", "package.json", "../bun.lock"].map(
    (file) => mtime(join(pkg, file)),
  ),
)
if (mtime(`${out}/bundle/index.js`) < newestSource) {
  const build = Bun.spawnSync(["bunx", "cf", "build"], {
    cwd: pkg,
    env: { ...process.env, CF_QUIET: "1" },
  })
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

// A stand-in for the Cloudflare Access team in front of /admin.
const ACCESS_TEAM = "https://acme.cloudflareaccess.com"
const ACCESS_AUD = "access-aud-tag"
const ADMIN = "admin@acme.test"
const accessKey = await generateKeyPair("RS256")
const accessJwk = { ...(await exportJWK(accessKey.publicKey)), kid: "access", alg: "RS256" }
const accessToken = () =>
  new SignJWT({ email: ADMIN })
    .setProtectedHeader({ alg: "RS256", kid: "access" })
    .setIssuer(ACCESS_TEAM)
    .setAudience(ACCESS_AUD)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(accessKey.privateKey)

const masterKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
// The built Worker with its own D1 and R2, and any extra bindings.
const startWorker = (extraEnv: Record<string, { type: "text"; value: string }> = {}) => {
  const mf = new Miniflare({
    // Serves /cdn-cgi/local/scheduled, to run the cron.
    unsafeTriggerHandlers: true,
    workers: [
      {
        config: {
          name: "portona",
          compatibilityDate: built.compatibilityDate,
          compatibilityFlags: built.compatibilityFlags,
          manifest: { mainModule: "index.js", modules },
          env: {
            ...extraEnv,
            DB: { type: "d1" },
            BACKUPS: { type: "r2" },
            BROKER_AUDIENCE: { type: "text", value: AUDIENCE },
            BROKER_MASTER_KEY: { type: "text", value: masterKey },
            PORTONA_POLICIES: { type: "json", value: TEST_POLICIES },
            PORTONA_ACCESS: { type: "json", value: TEST_ACCESS },
            PORTONA_ADMIN: {
              type: "json",
              value: { teamDomain: ACCESS_TEAM, audience: ACCESS_AUD, emails: [ADMIN] },
            },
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
              request.url === `${AMP_ISSUER}/jwks.json` ||
              request.url === ISSUERS["github-actions"].jwks
                ? MiniflareResponse.json({ keys: [jwk] })
                : request.url === `${ACCESS_TEAM}/cdn-cgi/access/certs`
                  ? MiniflareResponse.json({ keys: [accessJwk] })
                  : new MiniflareResponse("not found", { status: 404 }),
          },
        },
      },
    ],
  })
  afterAll(() => mf.dispose())
  return mf
}
const mf = startWorker()

const db = await mf.getD1Database("DB")
await applyMigrations(db)
// PATH is a name the client never asks for, so it must not reach the command.
await Effect.runPromise(
  Effect.andThen(
    setSecret({ bundle: "acme/sync", name: "EMDASH_TOKEN", value: "emdash-1", actor: "seed" }),
    setSecret({ bundle: "acme/sync", name: "PATH", value: "/nowhere", actor: "seed" }),
  )
    .pipe(
      Effect.andThen(
        setSecret({ bundle: "acme/deploy", name: "DEPLOY_KEY", value: "deploy-1", actor: "seed" }),
      ),
    )
    .pipe(
      Effect.andThen(
        setSecret({ bundle: "webapp/staging", name: "TWILIO_SID", value: "sid-s", actor: "seed" }),
      ),
    )
    .pipe(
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

// Exits 7 only if the requested secret reached the command's environment and
// the unrequested PATH did not.
const checkSecret = [
  process.execPath,
  "-e",
  "process.exit(process.env.EMDASH_TOKEN === 'emdash-1' && process.env.PATH !== '/nowhere' ? 7 : 1)",
]
const client = (overrides: Partial<Parameters<typeof run>[0]> = {}) =>
  run({
    url,
    audience: AUDIENCE,
    bundle: "acme/sync",
    names: ["EMDASH_TOKEN"],
    command: checkSecret,
    mintToken: mintToken(),
    ...overrides,
  })

test("the client runs a command with the requested secrets only and passes its exit code through", async () => {
  expect(await client()).toBe(7)
})

// The broker-run CLI as a GitHub Actions job runs it, with the job's token
// endpoint at `github`. Returns its exit code and everything it printed.
const brokerRun = async (options: { url: string; github: string; command: Array<string> }) => {
  const cli = Bun.spawn(
    [
      process.execPath,
      join(pkg, "client/broker-run.ts"),
      "--bundle",
      "acme/deploy",
      "--env",
      "DEPLOY_KEY",
      "--",
      ...options.command,
    ],
    {
      env: {
        BROKER_URL: options.url,
        BROKER_AUDIENCE: AUDIENCE,
        ACTIONS_ID_TOKEN_REQUEST_URL: `${options.github}/token?api-version=2.0`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [code, stdout, stderr] = await Promise.all([
    cli.exited,
    new Response(cli.stdout).text(),
    new Response(cli.stderr).text(),
  ])
  return { code, output: stdout + stderr }
}

test("in a GitHub Actions job, the broker-run CLI exchanges the job's OIDC token and prints no secret", async () => {
  // GitHub's token endpoint, as a job with id-token: write sees it.
  const seen: Array<{ auth: string | null; audience: string | null }> = []
  const github = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const audience = new URL(request.url).searchParams.get("audience")
      seen.push({ auth: request.headers.get("authorization"), audience })
      return Response.json({ value: await sign({ ...githubClaims(Date.now()), aud: audience! }) })
    },
  })
  // A stand-in for Portona refusing, with a reply the CLI must not echo.
  const refusing = Bun.serve({
    port: 0,
    fetch: () => new Response("refused canary-reply-41d2", { status: 403 }),
  })
  try {
    const granted = await brokerRun({
      url,
      github: `http://localhost:${github.port}`,
      command: [
        process.execPath,
        "-e",
        "process.exit(process.env.DEPLOY_KEY === 'deploy-1' ? 7 : 1)",
      ],
    })
    expect(granted).toEqual({ code: 7, output: "" })
    expect(seen).toEqual([{ auth: "Bearer request-token", audience: AUDIENCE }])

    const refused = await brokerRun({
      url: `http://localhost:${refusing.port}`,
      github: `http://localhost:${github.port}`,
      command: [process.execPath, "-e", "console.log('sentinel: the command ran')"],
    })
    expect(refused.code).toBe(1)
    expect(refused.output).toContain("Portona refused acme/deploy: HTTP 403")
    expect(refused.output).not.toContain("canary-reply-41d2")
    expect(refused.output).not.toContain("sentinel")
  } finally {
    await github.stop()
    await refusing.stop()
  }
})

test("the client stops without running the command when Portona refuses, without echoing its reply", async () => {
  await expect(client({ mintToken: mintToken({ project_id: "another-project" }) })).rejects.toThrow(
    new BrokerError("Portona refused acme/sync: HTTP 403"),
  )
})

test("the client fetches only granted names from a narrowed grant, recording the grant", async () => {
  const code = await client({
    bundle: "webapp/staging",
    names: ["TWILIO_SID"],
    command: [process.execPath, "-e", "process.exit(process.env.TWILIO_SID === 'sid-s' ? 7 : 1)"],
  })
  expect(code).toBe(7)
  expect(
    await db
      .prepare(
        "select outcome, names, environment_id, grant_ids from audit order by id desc limit 1",
      )
      .first(),
  ).toEqual({
    outcome: "ok",
    names: '["TWILIO_SID"]',
    environment_id: "env_webappstaging1",
    grant_ids: '["amp-dev-twilio"]',
  })
})

test("Portona refuses a missing or ungranted name, so the command never runs", async () => {
  for (const [bundle, names] of [
    ["acme/sync", ["EMDASH_TOKEN", "MISSING_TOKEN"]],
    ["webapp/staging", ["TWILIO_SID", "STRIPE_KEY"]],
  ] as const) {
    await expect(client({ bundle, names: [...names] })).rejects.toThrow(
      new BrokerError(`Portona refused ${bundle}: HTTP 403`),
    )
  }
})

test("the client drops names it did not ask for, as an older Portona returns them", async () => {
  const older = Bun.serve({
    port: 0,
    fetch: () => Response.json({ secrets: { EMDASH_TOKEN: "emdash-1", PATH: "/nowhere" } }),
  })
  try {
    expect(await client({ url: `http://localhost:${older.port}` })).toBe(7)
    await expect(
      client({ url: `http://localhost:${older.port}`, names: ["EMDASH_TOKEN", "MISSING_TOKEN"] }),
    ).rejects.toThrow(new BrokerError("acme/sync has no value for MISSING_TOKEN"))
  } finally {
    await older.stop()
  }
})

test("the client refuses plain HTTP off loopback, and redirects, before sending a token", async () => {
  let minted = 0
  const counting = async (audience: string) => {
    minted++
    return mintToken()(audience)
  }
  await expect(client({ url: "http://portona.example", mintToken: counting })).rejects.toThrow(
    new BrokerError("BROKER_URL must use https"),
  )
  expect(minted).toBe(0)
  const redirector = Bun.serve({
    port: 0,
    fetch: () => Response.redirect(new URL("/v1/exchange", url).href, 307),
  })
  try {
    await expect(client({ url: `http://localhost:${redirector.port}` })).rejects.toThrow(
      new BrokerError(`could not reach Portona at http://localhost:${redirector.port}`),
    )
  } finally {
    await redirector.stop()
  }
})

test("the admin API answers only with an Access token, verified against the team's certs", async () => {
  const bundles = (headers: Record<string, string>) =>
    fetch(new URL("/admin/api/bundles", url), { headers })
  expect((await bundles({})).status).toBe(403)
  const response = await bundles({ "cf-access-jwt-assertion": await accessToken() })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ admin: ADMIN })
})

test("the admin page shell is served only through the Access check", async () => {
  expect((await fetch(new URL("/admin", url))).status).toBe(403)
  expect((await fetch(new URL("/ADMIN/", url))).status).toBe(403)
  const page = await fetch(new URL("/admin", url), {
    headers: { "cf-access-jwt-assertion": await accessToken() },
  })
  expect(page.status).toBe(200)
  expect(await page.text()).toContain("<html")
})

test("every path outside the public ones needs Access, however it is spelt", async () => {
  const at = (path: string) => fetch(url.slice(0, -1) + path)
  for (const path of [
    "/admin",
    "/ADMIN/",
    "/Admin/api/bundles",
    "/Healthz",
    "/v1/Exchange",
    "/nope",
    // Runtimes may collapse a leading empty segment before the Worker sees it.
    "//admin",
  ]) {
    expect([path, (await at(path)).status]).toEqual([path, 403])
  }
  // Paths the router could read differently from the gate are refused outright.
  for (const path of [
    "/%61dmin",
    "/%2561dmin",
    "/x/..%2Fadmin",
    "/admin%2Fapi/bundles",
    "/admin//api/bundles",
  ]) {
    expect([path, (await at(path)).status]).toEqual([path, 400])
  }
  for (const path of ["/", "/healthz"]) expect([path, (await at(path)).status]).toEqual([path, 200])
})

test("server functions are not served", async () => {
  for (const path of ["/_serverFn/anything", "/_SERVERFN/x"]) {
    const response = await fetch(new URL(path, url), { method: "POST" })
    expect(response.status).toBe(404)
  }
})

test("the daily cron writes an encrypted backup to R2", async () => {
  const response = await fetch(new URL("/cdn-cgi/local/scheduled", url))
  expect(response.status).toBe(200)
  const backups = await (await mf.getR2Bucket("BACKUPS")).list({ prefix: "backups/" })
  expect(backups.objects.map((o) => o.key)).toEqual([
    `backups/${new Date().toISOString().slice(0, 10)}.json`,
  ])
  const text = await (await (await mf.getR2Bucket("BACKUPS")).get(backups.objects[0].key))!.text()
  expect(text).toContain("EMDASH_TOKEN")
  expect(text).not.toContain("emdash-1")
  expect(JSON.parse(text)).toMatchObject({ format: "portona-backup/2" })
})

test("in maintenance, the daily cron writes nothing, so a recovery's backup and ledger stay as they are", async () => {
  // Mid-recovery into a fresh database: migrated but empty, and today's
  // backup in R2 is the one about to be restored.
  const recovering = startWorker({ PORTONA_MAINTENANCE: { type: "text", value: "on" } })
  const fresh = await recovering.getD1Database("DB")
  await applyMigrations(fresh)
  const bucket = await recovering.getR2Bucket("BACKUPS")
  const key = `backups/${new Date().toISOString().slice(0, 10)}.json`
  await bucket.put(key, "today's backup")
  const response = await fetch(new URL("/cdn-cgi/local/scheduled", String(await recovering.ready)))
  expect(response.status).toBe(200)
  // Not replaced by a backup of the empty database...
  expect(await (await bucket.get(key))!.text()).toBe("today's backup")
  // ...and the configuration's environments not recorded ahead of the
  // backup's ledger, which the restore only adds where there are gaps.
  expect(await fresh.prepare("select count(*) as n from environments").first()).toEqual({ n: 0 })
})
