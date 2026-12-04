import { bindings, defineConfig, triggers } from "cf/config"
import type { Access, AdminConfig } from "./src/config"

// Local development, and the build that `bun run build:release` packages.
// Real deployments live in their own repositories and deploy the release with
// `portona/stack` (see README).
export default defineConfig({
  worker: {
    name: "portona",
    compatibilityDate: "2026-11-23",
    // webcrypto_modern_algorithms: ML-DSA token signatures (see src/token.ts).
    compatibilityFlags: ["nodejs_compat", "webcrypto_modern_algorithms"],
    entrypoint: "./src/server.ts",
    // Daily: encrypted backup to R2, and expired jti cleanup.
    triggers: [triggers.scheduled({ schedule: "17 3 * * *" })],
    env: {
      DB: bindings.d1({ name: "portona" }),
      BACKUPS: bindings.r2({ name: "portona-backups" }),
      BROKER_AUDIENCE: bindings.text("urn:portona:dev"),
      // The wrapping key: 32 random bytes, base64. Locally, set it in
      // .dev.vars; deployments set it with `portona-keys init`.
      PORTONA_WRAPPING_KEY: bindings.secret(),
      // Per client IP. The namespace is an account-unique integer.
      EXCHANGE_RATE_LIMIT: bindings.rateLimit({
        namespace: "1001",
        simple: { limit: 30, period: 60 },
      }),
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
