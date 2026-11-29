---
title: Deploying your own
description: Set up a deployment repository that installs a Portona release with your policies and Cloudflare settings.
---

Portona is the engine. Each deployment lives in its own repository, usually private, that holds its
access policies and Cloudflare settings. The public repository never contains deployment values.

## What a deployment repository needs

- `package.json` depending on a Portona release tarball, such as
  `https://github.com/mylescarrick/portona/releases/download/v0.2.3/portona-0.2.3.tgz`. The lockfile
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
bunx portona-assemble [--mode staging]   # validates access, writes .cloudflare/output
bunx cf deploy --prebuilt
```

`portona-assemble` decodes `PORTONA_ACCESS`, `PORTONA_POLICIES` and `PORTONA_ADMIN` strictly, so an unknown or
misspelt key fails the build. It then wraps your config around the prebuilt Worker from the release.
The compatibility date and flags come from the prebuilt Worker, because its code was bundled for
them.

Give each deployment, such as staging and production, its own audience, D1 database, R2 bucket,
master key and rate-limit namespace. A staging token is then refused by production.

## Master key

Generate one with:

```sh
openssl rand -base64 32
```

Store it as the Worker secret `BROKER_MASTER_KEY`, and save a copy with its key id in a password
manager **before** storing any secret. Without it, every secret and every backup is unrecoverable.

## Releases

Pushing a `v*` tag to the Portona repository runs CI and publishes `portona-<version>.tgz` as a
GitHub release. To upgrade, move your dependency to the new tarball's URL in a reviewed commit,
apply any new migrations from `node_modules/portona/migrations` before deploying
(`cf d1 migrations apply <database-id>`), then deploy. Migrations only add, so the previous release
keeps working on a migrated database. The [changelog](/changelog/) describes each release.
