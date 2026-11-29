import { bindings, defineConfig, triggers } from "cf/config"
import type { Access, AdminConfig, Policies } from "./src/config"

// Local development, and the build that `bun run build:release` packages.
// Real deployments live in their own repositories: they supply a config like
// this one and run `portona-assemble` (see README).
export default defineConfig({
  worker: {
    name: "portona",
    compatibilityDate: "2026-11-23",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "./src/server.ts",
    // Daily: encrypted backup to R2, and expired jti cleanup.
    triggers: [triggers.scheduled({ schedule: "17 3 * * *" })],
    env: {
      DB: bindings.d1({ name: "portona" }),
      BACKUPS: bindings.r2({ name: "portona-backups" }),
      BROKER_AUDIENCE: bindings.text("urn:portona:dev"),
      // 32 random bytes, base64. Locally, set it in .dev.vars.
      BROKER_MASTER_KEY: bindings.secret(),
      // Per client IP. The namespace is an account-unique integer.
      EXCHANGE_RATE_LIMIT: bindings.rateLimit({
        namespace: "1001",
        simple: { limit: 30, period: 60 },
      }),
      PORTONA_POLICIES: bindings.json({
        "example/dev": {
          issuer: "amp",
          claims: {
            user_id: "user_example",
            project_id: "project-example",
            token_use: "exchanged",
          },
        },
      } satisfies Policies),
      PORTONA_ACCESS: bindings.json({
        environments: { "example/staging": { id: "env_example0001" } },
        grants: {
          "example-dev-twilio": {
            environment: "example/staging",
            principal: {
              issuer: "amp",
              claims: {
                user_id: "user_example",
                project_id: "project-example",
                token_use: "exchanged",
              },
            },
            permission: "fetch",
            names: ["TWILIO_AUTH_TOKEN"],
            note: "Local development",
          },
        },
      } satisfies Access),
      // Optional: without it the admin pages are off. Locally there is no
      // Access in front, so every /admin request is refused.
      PORTONA_ADMIN: bindings.json({
        teamDomain: "https://example.cloudflareaccess.com",
        audience: "example-access-aud-tag",
        emails: ["admin@example.com"],
      } satisfies AdminConfig),
    },
  },
})
