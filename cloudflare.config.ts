import { bindings, defineConfig, triggers } from "cf/config"
import type { Policies } from "./src/config"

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
    },
  },
})
