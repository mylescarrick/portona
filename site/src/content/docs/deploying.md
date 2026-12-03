---
title: Deploying your own
description: Set up a deployment repository that installs a Portona release with your policies and Cloudflare settings.
---

Portona is the engine. Each deployment lives in its own repository, usually private, that holds its
access policies and Cloudflare settings. The public repository never contains deployment values.

## What a deployment repository needs

- `package.json` depending on a Portona release tarball, such as
  `https://github.com/mylescarrick/portona/releases/download/v0.4.1/portona-0.4.1.tgz`. The lockfile
  records the tarball's hash.
- `cloudflare.config.ts` with the Worker's name and these bindings:
  - `DB`: a D1 database
  - `BACKUPS`: an R2 bucket
  - `BROKER_AUDIENCE`: the audience tokens must carry, unique to this deployment
  - `BROKER_MASTER_KEY: bindings.secret()`
  - `EXCHANGE_RATE_LIMIT: bindings.rateLimit(...)`
  - `PORTONA_ACCESS: bindings.json(access)`, `PORTONA_POLICIES: bindings.json(policies)`, or both
- `access.ts` typed with `import type { Access } from "portona/config"`, or `policies.ts` typed with
  `Policies`. See [Environments and grants](/policies/).
- Optionally `PORTONA_ADMIN: bindings.json({ teamDomain, audience, emails } satisfies AdminConfig)`
  to turn on the [admin pages](/admin-pages/).

## Deploy

```sh
bunx --no-install portona-assemble [--mode staging]   # validates access, writes .cloudflare/output
bunx --no-install cf deploy --prebuilt
```

`portona-assemble` decodes `PORTONA_ACCESS`, `PORTONA_POLICIES` and `PORTONA_ADMIN` strictly, so an unknown or
misspelt key fails the build. It then wraps your config around the prebuilt Worker from the release.
The compatibility date and flags come from the prebuilt Worker, because its code was bundled for
them.

Give each deployment, such as staging and production, its own audience, D1 database, R2 bucket,
master key and rate-limit namespace. A staging token is then refused by production.

## Declaring a deployment with Alchemy (preview)

From v0.6.6 the engine also exports `portona/stack`, which declares a stage's Cloudflare resources
with [Alchemy](https://alchemy.run): the Worker, its D1 database (with the release's migrations),
the backup bucket, the rate limit, the daily cron and, with `admin`, a Cloudflare Access
application on `<host>/admin`. It replaces `cloudflare.config.ts` and `portona-assemble` once a
deployment moves to it; until then, deploy as above.

```ts
// alchemy.run.ts
import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Effect } from "effect"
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

Install `alchemy`, `@alchemy.run/cloudflare` and `@effect/platform-node` at the versions the
release lists, and run the CLI with `DO_NOT_TRACK=1`, which turns off its telemetry.

- It deploys the release's prebuilt Worker byte for byte, with the compatibility date and flags it
  was built for. Nothing is rebundled.
- The Worker, the database and the bucket are protected: a plan that would delete or replace one
  fails before anything changes. The Worker is protected because it holds the keys.
- No key is declared. Set `BROKER_MASTER_KEY` with `cf` and `PORTONA_WRAPPING_KEY` with
  `portona-keys`, as below; Alchemy leaves secrets it didn't upload alone, so no key reaches its
  state.
- Access covers `/admin` only, so `/v1/exchange` and `/healthz` stay public, and `PORTONA_ADMIN`'s
  audience comes from the application itself. Pass `applicationId` to take over an application made
  by hand.
- `access`, `policies` and `admin` are decoded as strictly as the Worker decodes them, so a mistake
  fails the plan.
- Alchemy keeps its own record of applied migrations. On its first deploy to an existing database it
  copies `d1_migrations` into that record, and never writes `d1_migrations` again: after that,
  apply migrations only through Alchemy.

## Master key

Generate one with:

```sh
openssl rand -base64 32
```

Store it as the Worker secret `BROKER_MASTER_KEY`, and save a copy with its key id in a password
manager **before** storing any secret. A Worker secret can't be read back, so without that copy,
replacing the key loses every row stored under it, in D1 and in every backup. Only secrets with a
current data-keyed copy would survive; see
[If a master key is lost](/rotating-the-master-key/#if-a-master-key-is-lost).

## Wrapping key

A second key, `PORTONA_WRAPPING_KEY`, wraps each environment's own data key. It's escrowed to your
team's RSA SSH keys, so creating it needs only a cf login that can write Workers, and an agent can
do it. List two or more people who can recover it in `portona-recipients.pub`, then, from a clean
checkout of your deployment repository's `origin/main`:

```sh
bunx --no-install portona-keys init --mode staging
```

It commits and pushes its escrow file to `keys/` before it sets the Worker secret. Then have each
recipient run the recovery drill. [Wrapping key escrow](/wrapping-key-escrow/) has the details, the recovery commands
and the limits.

The admin page's Keys view shows the key's id. Don't set it to a master key: the Worker refuses one.

With the key set, every admin change to a `PORTONA_ACCESS` environment also stores the value under
that environment's own data key, in the same transaction. The first write creates the data key.
The master-key rows stay complete, so a Worker without the key, or an earlier release, works as
before. **Backfill data keys** on the Keys view copies existing secrets across and moves each
environment's reads to its data-keyed copies once all of them are copied; see
[Wrapping key escrow](/wrapping-key-escrow/#where-this-stands). Backups hold the data keys and
copies too; see [Backups and recovery](/backups-and-recovery/).

## Releases

Pushing a `v*` tag to the Portona repository runs CI and publishes `portona-<version>.tgz` as a
GitHub release. The [changelog](/changelog/) describes each release. To upgrade:

1. Move your dependency to the new tarball's URL in a reviewed commit, and run `bun install`.
2. Apply any new migrations to each deployment's D1 before deploying it. `cf` evaluates
   `cloudflare.config.ts` when it runs inside your repository, so run it from outside, with
   absolute paths:

   ```sh
   repo=$PWD
   (cd ~ && "$repo/node_modules/.bin/cf" d1 migrations apply <database-id> \
     --dir "$repo/node_modules/portona/migrations")
   ```

   It takes the database's ID, not its name. A fresh database needs every migration, which this
   applies in order.

3. Deploy staging, check it, then deploy production.

Migrations only add, so the previous release keeps working on a migrated database; never undo
one.

### Rolling back

Roll back with a Cloudflare version rollback of the Worker, which keeps the bindings that version
was deployed with. Reverting the dependency alone isn't enough when your access configuration uses
something the older release can't read. For example, a 0.3 Worker reads only `PORTONA_POLICIES`, so
rolling a deployment that uses `PORTONA_ACCESS` back to 0.3 means restoring its old policies too.
Those grant whole environments, so name-narrowed grants widen again. If that's not acceptable, turn
on maintenance instead of rolling back.
