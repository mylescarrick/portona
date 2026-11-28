import { bindings, defineConfig, triggers } from "cf/config"

// One config, two Workers. `cf deploy --mode staging` targets staging; every
// other mode, including local `cf dev`, uses the production names.
export default defineConfig(({ mode }) => {
  const staging = mode === "staging"
  const name = staging ? "portona-staging" : "portona"
  return {
    accountId: "ce69974f7146c855a52cf653862843c4",
    worker: {
      name,
      compatibilityDate: "2026-11-23",
      compatibilityFlags: ["nodejs_compat"],
      entrypoint: "./src/server.ts",
      workersDev: true,
      // Daily: encrypted backup to R2, and expired jti cleanup.
      triggers: [triggers.scheduled({ schedule: "17 3 * * *" })],
      env: {
        DB: bindings.d1({ name }),
        BACKUPS: bindings.r2({ name: `${name}-backups` }),
        BROKER_AUDIENCE: bindings.text(
          staging ? "urn:portona:mylescarrick:staging" : "urn:portona:mylescarrick",
        ),
      },
    },
  }
})
