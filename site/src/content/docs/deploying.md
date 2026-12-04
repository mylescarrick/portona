---
title: Deploying your own
description: Set up a deployment repository that installs a Portona release and declares its stages with Alchemy.
---

Portona is the engine. Each deployment lives in its own repository, usually private, that holds its
access configuration and Cloudflare settings. The public repository never contains deployment
values.

## What a deployment repository needs

- `package.json` depending on a Portona release tarball, such as
  `https://github.com/mylescarrick/portona/releases/download/v0.7.0/portona-0.7.0.tgz`, and on
  `alchemy`, `@alchemy.run/cloudflare` and `@effect/platform-node` at the versions the release
  lists. The lockfile records the tarball's hash.
- `access.ts` typed with `import type { Access } from "portona/config"`. See
  [Environments and grants](/policies/).
- `alchemy.run.ts`, declaring each stage with `portona/stack` (below).
- `portona-recipients.pub`, the [wrapping key's recipients](/wrapping-key-escrow/#recipients), and
  `keys/`, where its escrows are committed.
- `cloudflare.config.ts` naming each mode's Worker and account, which `portona-keys` reads to find
  the Worker it sets the key on:

  ```ts
  import { defineConfig } from "cf/config"
  export default defineConfig(({ mode }) => ({
    accountId: "<account id>",
    worker: { name: mode === "staging" ? "portona-staging" : "portona" },
  }))
  ```

## Declaring a stage

`portona/stack` declares a stage's Cloudflare resources with [Alchemy](https://alchemy.run): the
Worker, its D1 database (with the release's migrations), the backup bucket, the rate limit, the
daily cron and, with `admin`, a Cloudflare Access application on `<host>/admin`.

```ts
// alchemy.run.ts
import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Portona } from "portona/stack"
import { stagingAccess } from "./access.ts"

export default Alchemy.Stack(
  "portona",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Portona({
    name: "portona-staging",
    audience: "urn:portona:example:staging",
    access: stagingAccess,
    rateLimit: { namespaceId: 1002 },
    admin: {
      host: "portona-staging.<subdomain>.workers.dev",
      teamDomain: "https://<team>.cloudflareaccess.com",
      emails: ["you@example.com"],
    },
    maintenance: process.env.PORTONA_MAINTENANCE === "on",
  }),
)
```

Run the Alchemy CLI with `DO_NOT_TRACK=1`, which turns off its telemetry.

- It deploys the release's prebuilt Worker byte for byte, with the compatibility date and flags it
  was built for, including `webcrypto_modern_algorithms` for ML-DSA token signatures. Nothing is
  rebundled.
- The Worker, the database and the bucket are protected: a plan that would delete or replace one
  fails before anything changes. The Worker is protected because it holds the wrapping key.
- No key is declared. Set `PORTONA_WRAPPING_KEY` with `portona-keys`, as below; Alchemy leaves
  secrets it didn't upload alone, so no key reaches its state.
- Access covers `/admin` only, so `/v1/exchange` and `/healthz` stay public, and `PORTONA_ADMIN`'s
  audience comes from the application itself. Pass `applicationId` to take over an application made
  by hand.
- `access` and `admin` are decoded as strictly as the Worker decodes them, so a mistake fails the
  plan.
- Migrations apply with the deploy, through Alchemy's own record of what it applied.

Give each stage, such as staging and production, its own audience, Worker, D1 database, R2 bucket,
wrapping key and rate-limit namespace. A staging token is then refused by production.

## Wrapping key

`PORTONA_WRAPPING_KEY` wraps each environment's own data key, and so guards every secret. It's
escrowed to your team's [age](https://age-encryption.org) post-quantum recipients, so creating it
needs only a cf login that can write Workers, and an agent can do it. List two or more people who
can recover it in `portona-recipients.pub`, deploy the stage, then, from a clean checkout of your
deployment repository's `origin/main`:

```sh
bunx --no-install portona-keys init --mode staging
```

It commits and pushes its escrow file to `keys/` before it sets the Worker secret. Then have each
recipient run the recovery drill. [Wrapping key escrow](/wrapping-key-escrow/) has the details, the
recovery commands and the limits, and [Rotating keys](/rotating-keys/) how to replace it.

Until the key is set, every exchange and admin request fails closed with a 500. The admin page's
Keys view shows its id once set. The first secret saved in an environment creates its data key.

## Releases

Pushing a `v*` tag to the Portona repository runs CI and publishes `portona-<version>.tgz` as a
GitHub release. The [changelog](/changelog/) describes each release. To upgrade:

1. Move your dependency to the new tarball's URL in a reviewed commit, and run `bun install`.
2. Deploy staging with Alchemy, which applies any new migrations, check it, then deploy production.

From v0.7.0, migrations only add, so the previous release keeps working on a migrated database;
never undo one. v0.7.0 itself starts from an empty database: it reads nothing an earlier release
wrote.

### Rolling back

Roll back with a Cloudflare version rollback of the Worker, which keeps the bindings that version
was deployed with. Rolling back to a release before v0.7.0 isn't possible on a v0.7.0 database. If
a rollback isn't safe, turn on maintenance instead.
