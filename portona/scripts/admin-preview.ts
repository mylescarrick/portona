// Serves the admin pages locally with dummy data, for screenshots and
// recordings. Runs the built Worker (`bun run build`) in Miniflare behind a
// proxy that plays Cloudflare Access: it adds a freshly signed Access token to
// every request, and the Worker checks it against a mocked team JWKS.
//
//   bun run preview:admin            # http://localhost:8788/admin
//   PORT=9000 MAINT=1 bun run preview:admin
//   ROTATING=1 bun run preview:admin # mid wrapping-key rotation
//
// Every value here is a placeholder. Never seed real names or secrets.
import { Glob } from "bun"
import { Effect, Layer } from "effect"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { Miniflare, Response as MiniflareResponse } from "miniflare"
import { join } from "node:path"
import { importWrappingKey, Wrapping } from "../src/crypto"
import { recordEnvironment } from "../src/ledger"
import { Db, rotateDataKey, setDetails, setFederation, setSecret, writeAudit } from "../src/store"
import { applyMigrations } from "../test/miniflare"

const out = join(import.meta.dir, "..", ".cloudflare/output/v1/workers/default")
const TEAM = "https://acme.cloudflareaccess.com"
const ADMIN = "admin@example.com"

const accessKey = await generateKeyPair("RS256")
const jwk = { ...(await exportJWK(accessKey.publicKey)), kid: "a", alg: "RS256" }
const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const [previousKey, currentKey] = [randomKey(), randomKey()]
const AUDIENCE = "urn:portona:preview"
const ID: Record<string, string> = {
  "acme/sync": "env_5r1y8t3u6i",
  "acme/deploy": "env_2p9o4l7k0j",
  // In the ledger, no longer configured.
  "acme/retired": "env_9h6g3f0d2s",
  "webapp/staging": "env_3k9q2m7x1c",
  "webapp/production": "env_8f2w6n4z0d",
}

const built = (await Bun.file(`${out}/worker.config.json`).json()) as {
  compatibilityDate: string
  compatibilityFlags: Array<string>
}
const modules: Record<string, { type: "esm"; contents: string }> = {}
for (const file of new Glob("**/*.js").scanSync(`${out}/bundle`)) {
  modules[file] = { type: "esm", contents: await Bun.file(`${out}/bundle/${file}`).text() }
}

const policy = (project_id: string) => ({
  issuer: "amp",
  claims: { user_id: "user_example", project_id, token_use: "exchanged" },
})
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
          ...(process.env.MAINT ? { PORTONA_MAINTENANCE: { type: "text", value: "on" } } : {}),
          PORTONA_WRAPPING_KEY: { type: "text", value: currentKey },
          ...(process.env.ROTATING
            ? { PORTONA_WRAPPING_KEY_PREVIOUS: { type: "text", value: previousKey } }
            : {}),
          PORTONA_ACCESS: {
            type: "json",
            value: {
              environments: {
                "acme/sync": { id: "env_5r1y8t3u6i" },
                "acme/deploy": { id: "env_2p9o4l7k0j" },
                "webapp/staging": { id: "env_3k9q2m7x1c" },
                "webapp/production": { id: "env_8f2w6n4z0d", protected: true },
              },
              grants: {
                "amp-sync": {
                  environment: "acme/sync",
                  principal: policy("project-sync"),
                  permission: "fetch",
                  note: "Syncs content from orbs",
                },
                "amp-deploy": {
                  environment: "acme/deploy",
                  principal: policy("project-deploy"),
                  permission: "fetch",
                  note: "Deploys from orbs",
                },
                "amp-webapp-twilio": {
                  environment: "webapp/staging",
                  principal: policy("project-webapp"),
                  permission: "fetch",
                  names: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"],
                  note: "Sends test SMS from orbs",
                },
                "amp-webapp-graph": {
                  environment: "webapp/staging",
                  principal: policy("project-webapp"),
                  permission: "fetch",
                  names: ["GRAPH_CLIENT_SECRET"],
                  expires: "2027-01-31T00:00:00Z",
                  note: "Until the Entra federation covers staging",
                },
                "gh-webapp-deploy": {
                  environment: "webapp/production",
                  principal: {
                    issuer: "github-actions",
                    claims: {
                      repository_owner_id: "1001",
                      repository_id: "2002",
                      ref: "refs/heads/main",
                      environment: "production",
                      workflow_ref: "example/webapp/.github/workflows/deploy.yml@refs/heads/main",
                      event_name: "push",
                    },
                  },
                  permission: "fetch",
                  names: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"],
                  note: "Pushes Twilio credentials into the production Worker on deploy",
                },
                "amp-incident-2026-11": {
                  environment: "webapp/production",
                  principal: policy("project-webapp"),
                  permission: "fetch",
                  expires: "2026-11-20T00:00:00Z",
                  note: "Incident follow-up, now over",
                },
              },
            },
          },
          PORTONA_ADMIN: {
            type: "json",
            value: { teamDomain: TEAM, audience: "aud", emails: [ADMIN] },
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
          handler: (request: Request) =>
            request.url === `${TEAM}/cdn-cgi/access/certs`
              ? MiniflareResponse.json({ keys: [jwk] })
              : new MiniflareResponse("not found", { status: 404 }),
        },
      },
    },
  ],
} as never)

// Seed: a few secrets in each environment, one environment whose data key
// was rotated, one name in the ledger no longer configured, and a few
// exchange audit rows. With ROTATING=1, acme/sync's data key is still
// wrapped by the previous wrapping key.
const db = await mf.getD1Database("DB")
await applyMigrations(db)
// CONFLICT=1 shows webapp/staging recreated: the ledger holds the name under
// an older ID.
if (process.env.CONFLICT) {
  await db
    .prepare("insert into environments (id, name, first_seen_at) values (?, ?, ?)")
    .bind("env_1a7c0r2b5e", "webapp/staging", "2026-10-02T03:00:00.000Z")
    .run()
}
const withKey = (key: string) =>
  Effect.provide(
    Layer.merge(
      Layer.succeed(Db, db as never),
      Layer.effect(
        Wrapping,
        Effect.map(importWrappingKey(key, AUDIENCE), (current) => ({ current })),
      ),
    ),
  )
const seed = (key: string, bundle: string, name: string, value: string) =>
  Effect.runPromise(
    Effect.andThen(
      recordEnvironment(ID[bundle], bundle),
      setSecret({ bundle, environment_id: ID[bundle], name, value, actor: ADMIN }),
      // With CONFLICT=1, webapp/staging's writes are refused, as the Worker's are.
    ).pipe(Effect.exit, withKey(key)),
  )
const syncKey = process.env.ROTATING ? previousKey : currentKey
await seed(syncKey, "acme/sync", "STAGING_ACCESS_CLIENT_ID", "x")
await seed(syncKey, "acme/sync", "EMDASH_TOKEN", "x")
await seed(syncKey, "acme/sync", "EMDASH_TOKEN", "y")
await seed(currentKey, "acme/retired", "OLD", "z")
for (const bundle of ["webapp/staging", "webapp/production"]) {
  for (const name of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"]) {
    await seed(currentKey, bundle, name, "x")
  }
}
await seed(currentKey, "webapp/staging", "GRAPH_CLIENT_SECRET", "x")
await Effect.runPromise(
  rotateDataKey({
    bundle: "webapp/production",
    environment_id: ID["webapp/production"],
    actor: ADMIN,
  }).pipe(withKey(currentKey)),
)
const run = <A, E>(effect: Effect.Effect<A, E, Db>) =>
  Effect.runPromise(effect.pipe(Effect.provideService(Db, db as never)))
await run(
  setDetails({
    bundle: "webapp/production",
    environment_id: ID["webapp/production"],
    name: "TWILIO_AUTH_TOKEN",
    owner: "Platform team",
    expires_at: "2027-05-31",
    notes: "API key SK… in the Twilio console, scoped to Messaging",
    actor: ADMIN,
  }),
)
await run(
  setDetails({
    bundle: "webapp/staging",
    environment_id: ID["webapp/staging"],
    name: "GRAPH_CLIENT_SECRET",
    owner: "Platform team",
    expires_at: "2026-12-10",
    notes: "Entra app webapp-staging, Certificates & secrets",
    actor: ADMIN,
  }),
)
await run(
  setFederation({
    bundle: "webapp/production",
    environment_id: ID["webapp/production"],
    name: "entra-graph",
    provider: "entra",
    issuer: "https://token.actions.githubusercontent.com",
    subject: "repo:example@1001/webapp@2002:environment:production",
    reference: "Entra app webapp-prod, federated credential github-production",
    owner: "Platform team",
    verified: true,
    actor: ADMIN,
  }),
)
await run(
  setFederation({
    bundle: "webapp/staging",
    environment_id: ID["webapp/staging"],
    name: "aws-uploads",
    provider: "aws",
    issuer: "https://token.actions.githubusercontent.com",
    subject: "repo:example@1001/webapp@2002:environment:staging",
    reference: "IAM role webapp-staging-uploads",
    owner: null,
    verified: false,
    actor: ADMIN,
  }),
)
for (const outcome of ["ok", "policy_mismatch:project_id", "replayed_jti"]) {
  await Effect.runPromise(
    writeAudit({
      actor: "user:user_example:project:project-sync",
      thread_id: "T-0123abcd",
      action: "exchange",
      bundle: "acme/sync",
      names: outcome === "ok" ? ["EMDASH_TOKEN", "STAGING_ACCESS_CLIENT_ID"] : [],
      outcome,
      environment_id: ID["acme/sync"],
      grant_ids: outcome === "ok" ? ["amp-sync"] : undefined,
    }).pipe(withKey(currentKey)),
  )
}

const upstream = new URL(String(await mf.ready))
const accessToken = () =>
  new SignJWT({ email: ADMIN })
    .setProtectedHeader({ alg: "RS256", kid: "a" })
    .setIssuer(TEAM)
    .setAudience("aud")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(accessKey.privateKey)

const server = Bun.serve({
  port: Number(process.env.PORT ?? 8788),
  async fetch(request) {
    const url = new URL(request.url)
    // Static assets, as Cloudflare serves them ahead of the Worker.
    if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/admin-ui/")) {
      const file = Bun.file(`${out}/assets${url.pathname}`)
      if (await file.exists()) return new Response(file)
    }
    url.protocol = upstream.protocol
    url.host = upstream.host
    const headers = new Headers(request.headers)
    headers.set("cf-access-jwt-assertion", await accessToken())
    headers.delete("accept-encoding")
    const response = await fetch(url, {
      method: request.method,
      headers,
      body: request.body,
      redirect: "manual",
    })
    const responseHeaders = new Headers(response.headers)
    responseHeaders.delete("content-encoding")
    responseHeaders.delete("content-length")
    return new Response(response.body, { status: response.status, headers: responseHeaders })
  },
})
console.log(`Admin preview at http://localhost:${server.port}/admin`)
