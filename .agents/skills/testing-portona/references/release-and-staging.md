# Releases, upgrades and staging

## Release smoke test

`release.yml` runs `scripts/release-smoke.ts` on the packed tarball before publishing it. Run it locally before tagging:

```sh
cd portona
bun run build:release && bun pm pack
bun scripts/release-smoke.ts portona-<version>.tgz
```

The script tests what a deployment will receive:

1. It installs the tarball into a scratch deployment (network needed for `cf`).
2. It checks the files the release ships: migrations, the prebuilt Worker with its compatibility flags (including `webcrypto_modern_algorithms`), and the bins.
3. It declares a stage with `portona/stack` and checks what it would deploy, without planning.
4. It runs the prebuilt Worker in Miniflare with the bindings the stack declares, and checks `/healthz` and exchanges.

It doesn't repeat the access decoder's invalid-input cases; `test/config.test.ts` owns those. When `portona/stack` or the files the release ships change, update the script in the same commit.

## Migrations and recovery

A new migration needs one **populated upgrade** test:

1. Apply the earlier migrations.
2. Write data the way the previous release did: a secret that decrypts, audit history and a live jti.
3. Apply the new migration.
4. Show that the current code still grants the secret and refuses the replay.
5. If rollback is supported, show that the previous release's reads and writes still work on the new schema.

A change to the backup format or schema also needs a **frozen backup**: a backup file written by the previous release, kept as a fixture, which restores into the current schema and decrypts. Today's writer and reader passing together can't show they still handle older backups. v0.7.0 started afresh with backup format 3, so the first such change after it freezes a format 3 fixture.

## Staging

Staging checks live in the deployment repository, because staging URLs, audiences and policies are deployment values and this repository is public. They cover only what workerd can't show. A bug staging finds also gets a local test when workerd can reproduce it.

Run a staging check when a release changes any of these:

- **Issuers or grants:** one synthetic request that should be allowed and one that should be refused, for each changed path, with the refusal reason checked in the audit log.
- **Access, admin routing or public paths:**
  - Check that the edge Access denial comes before the Worker.
  - Check separately that the Worker's own gate refuses a request sent straight to the origin.
  - If the admin page's browser wiring changed, run one real write and read it back in a browser.
- **Cron or backups:** a **new** backup written by the candidate release, or a successful scheduled run. An object that merely exists after some wait doesn't count.
- **Migrations or restore:** apply the migration on a hosted D1, or rehearse the restore.

Use screenshots to review visual changes; they don't count as tests.
