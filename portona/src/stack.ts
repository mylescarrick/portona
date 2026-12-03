import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Output from "alchemy/Output"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { decodeAdminConfig, type Access, type AdminConfig, type Policies } from "./config"
import { loadAccess } from "./policies"

// Portona's Cloudflare resources, declared with Alchemy and exported as
// `portona/stack`. A deployment calls Portona(...) once per stage from its
// alchemy.run.ts, with its own names, access configuration and admins; this
// module holds no deployment values.
//
// What deploys is the Worker this package was released with (dist/worker,
// built by `bun run build:release` and run by release smoke), uploaded byte
// for byte: Alchemy never rebundles it.
//
// Keys are never declared here. BROKER_MASTER_KEY is set with `cf`, and
// PORTONA_WRAPPING_KEY by `portona-keys init` once its escrow is on origin;
// Alchemy leaves secrets it didn't upload alone. No key may pass through a
// deploy tool's props or state, and the Worker that holds them, the database
// and the backups are protected: a plan that would delete or replace one
// fails before anything changes.

export type PortonaProps = {
  // The Worker's name. The database takes the same name, and the backup
  // bucket `<name>-backups`.
  readonly name: string
  // BROKER_AUDIENCE: tokens minted for another deployment are refused.
  readonly audience: string
  // PORTONA_ACCESS and PORTONA_POLICIES, decoded as strictly as the Worker
  // decodes them, so a configuration it would refuse fails the plan. At
  // least one.
  readonly access?: Access
  readonly policies?: Policies
  // Per client IP, 60 s windows. Namespace IDs are unique in the account.
  readonly rateLimit: { readonly namespaceId: number; readonly limit?: number }
  // The admin pages, behind a Cloudflare Access application on `<host>/admin`
  // only: /v1/exchange and /healthz must stay public. The Worker checks the
  // Access token itself too, against the application's audience. Without
  // `admin` the admin pages are off.
  readonly admin?: {
    // The Worker's hostname, such as `<name>.<subdomain>.workers.dev`.
    readonly host: string
    readonly teamDomain: string
    readonly emails: readonly [string, ...Array<string>]
    // An Access application made by hand, to take over with its audience.
    readonly applicationId?: string
    // The application's policies. Omit to leave its live policies as they
    // are; a new application needs at least one.
    readonly policies?: Cloudflare.Access.ApplicationProps["policies"]
  }
  // PORTONA_MAINTENANCE: refuses exchanges and admin changes, and the cron
  // skips every task. A binding, so restoring the database can't turn it off.
  readonly maintenance?: boolean
  // Workers Logs. The Worker never logs values.
  readonly observability?: boolean
  // Where D1 keeps its primary copy. Fixed once the database exists.
  readonly location?: "wnam" | "enam" | "weur" | "eeur" | "apac" | "oc"
  // The prebuilt Worker to deploy. Defaults to this package's dist/worker.
  readonly release?: string
}

const packageDir = fileURLToPath(new URL("..", import.meta.url))

// The daily cron: an encrypted backup to R2, and pruning.
export const CRON = "17 3 * * *"

export const Portona = (props: PortonaProps) =>
  Effect.gen(function* () {
    // Fail at plan time for anything the Worker would refuse at run time.
    if (props.access === undefined && props.policies === undefined) {
      return yield* Effect.die(new Error("Portona needs access, policies or both"))
    }
    yield* loadAccess(props.policies, props.access)
    const admin = props.admin
    // The audience comes from the Access application at deploy time.
    if (admin) {
      yield* decodeAdminConfig({
        teamDomain: admin.teamDomain,
        audience: "from the Access application",
        emails: admin.emails,
      })
    }

    const release = props.release ?? `${packageDir}dist/worker`
    // The compatibility date and flags the Worker was bundled for.
    const built = JSON.parse(readFileSync(`${release}/worker.config.json`, "utf8")) as {
      readonly compatibilityDate: string
      readonly compatibilityFlags: Array<string>
    }

    const db = yield* Cloudflare.D1.Database("Database", {
      name: props.name,
      ...(props.location && { primaryLocationHint: props.location }),
      migrations: { dir: `${packageDir}migrations` },
    }).pipe(RemovalPolicy.protect())
    const backups = yield* Cloudflare.R2.Bucket("Backups", {
      name: `${props.name}-backups`,
    }).pipe(RemovalPolicy.protect())

    let adminConfig: Output.Output<AdminConfig> | undefined
    if (admin) {
      const application = yield* Cloudflare.Access.Application("Admin", {
        type: "self_hosted",
        name: `${props.name} admin`,
        domain: `${admin.host}/admin`,
        ...(admin.applicationId && { applicationId: admin.applicationId }),
        ...(admin.policies && { policies: admin.policies }),
      }).pipe(RemovalPolicy.retain())
      adminConfig = Output.map(application.aud, (audience) => ({
        teamDomain: admin.teamDomain,
        audience,
        emails: admin.emails,
      }))
    }

    const worker = yield* Cloudflare.Worker("Worker", {
      name: props.name,
      main: `${release}/bundle/index.js`,
      bundle: false,
      compatibility: { date: built.compatibilityDate, flags: built.compatibilityFlags },
      assets: `${release}/assets`,
      // No per-version preview URLs: each would be another live copy of the
      // broker.
      workersDev: { enabled: true, previewsEnabled: false },
      observability: props.observability
        ? { enabled: true, logs: { enabled: true, invocationLogs: true } }
        : { enabled: false },
      crons: [CRON],
      env: {
        DB: db,
        BACKUPS: backups,
        BROKER_AUDIENCE: props.audience,
        EXCHANGE_RATE_LIMIT: Cloudflare.RateLimit("EXCHANGE_RATE_LIMIT", {
          namespaceId: props.rateLimit.namespaceId,
          simple: { limit: props.rateLimit.limit ?? 30, period: 60 },
        }),
        ...(props.access && { PORTONA_ACCESS: props.access }),
        ...(props.policies && { PORTONA_POLICIES: props.policies }),
        ...(adminConfig && { PORTONA_ADMIN: adminConfig }),
        ...(props.maintenance && { PORTONA_MAINTENANCE: "on" }),
      },
    }).pipe(RemovalPolicy.protect())
    return { url: worker.url, databaseId: db.databaseId }
  })
