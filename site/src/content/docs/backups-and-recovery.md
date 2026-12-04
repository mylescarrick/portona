---
title: Backups and recovery
description: Daily encrypted backups to R2, the maintenance switch, and how to restore.
---

A daily cron writes one snapshot of the database, still encrypted, to the `BACKUPS` bucket as
`backups/YYYY-MM-DD.json`, and deletes backups older than 90 days. It also prunes audit rows and
expired token records. D1 Time Travel keeps a further 30 days of history.

The snapshot is format 3, from v0.7.0. It's read in one transaction, and holds:

- the [environment ledger](/policies/#environments);
- each environment's data keys, still wrapped;
- every secret, encrypted under its environment's data key, with its details;
- every federation;
- the ids of the wrapping keys its data keys need.

Backups from earlier releases aren't read: v0.7.0 started from an empty database.

:::caution[Keep every wrapping key's escrow]
A backup never holds the wrapping key. Its escrow in the deployment repository is its copy; see
[Wrapping key escrow](/wrapping-key-escrow/). After [rotating it](/rotating-keys/#rotating-the-wrapping-key),
keep the old key's escrow for as long as a backup names its id: 90 days.
:::

## Maintenance

With `maintenance: true` in the deployment's stage, the Worker refuses exchanges (503) and admin
changes, and writes nothing to D1 for them. The admin page shows a banner.
The daily cron does nothing either, so it can't replace the day's backup with a copy of a database
mid-recovery, or record the configured environments ahead of the ledger being restored.
It's a binding rather than a database row, so restoring or rolling back the database can't turn it
off. Remove it and deploy to reopen.

## Recovering

1. **Turn maintenance on** and deploy. Check that `POST /v1/exchange` returns 503.
2. **Recover**, in one of three ways:
   - **Restore a backup in place**, to undo changes to some secrets. Each backed-up secret and
     federation replaces the row of the same environment and name; other rows, and the record of
     used tokens, are kept. The ledger only fills gaps, so its current rows win, and nothing is
     restored for an environment the ledger doesn't hold live under the backup's own ID and name,
     such as one [retired](/policies/#retiring-a-name) since. Data keys also
     fill gaps only: one the database already holds stays as it is, and a restored key becomes
     decrypt-only where the environment has an active one, until its next rotation. A secret comes
     back only beside the exact data key it was encrypted with; otherwise it's skipped, never stored
     unreadable. The batch runs as one transaction and adds a `restore` audit row.

     ```sh
     bunx --no-install portona-restore backups/2026-11-28.json > restore.json
     bunx --no-install cf d1 query <database-id> --batch @restore.json
     ```

     `portona-restore` first prints the backup's format and the wrapping key ids its data keys need.
     Check that the Worker has each of them, as `PORTONA_WRAPPING_KEY` or
     `PORTONA_WRAPPING_KEY_PREVIOUS`, before running the batch.

   - **Restore into a fresh database**, to get exactly the backup's rows: create a D1 database,
     apply the migrations, run the same two commands against it, then point `DB` at it.
   - **Roll back with Time Travel** (`cf d1 time-travel restore`), which rolls back every table.

3. **Keep maintenance on for 61 minutes** (the longest token lifetime plus clock skew) after a fresh
   database or a Time Travel rollback. Both lose the record of which tokens were already used, so a
   token used before the recovery could otherwise be replayed until it expires. An in-place restore
   keeps that record and can reopen once checked.
4. **Check the keys.** On the admin page, Keys lists the wrapping key ids the data keys use. If a
   restore brought back data keys under an older wrapping key, set it as
   `PORTONA_WRAPPING_KEY_PREVIOUS` now, so the check below reads them. Re-wrap only after
   maintenance is off, since maintenance refuses every admin change (see
   [Rolling back past a rotation](/rotating-keys/#rolling-back-past-a-rotation)). If the Worker
   lost its wrapping key, put back the one its escrow names (see
   [Wrapping key escrow](/wrapping-key-escrow/#recovering-it)), never a new one.
5. **Check every row** (see below), and compare it with a check saved before the recovery, if
   you have one.
6. **Turn maintenance off** and deploy. If step 4 set a previous key, re-wrap now, until it reports
   none remaining, then delete the previous key.

## Checking every row

`/admin/api/verify` checks every secret row by row. Open it in your browser while signed in to the
admin page; it answers in maintenance too, since it changes nothing. Inside the Worker it decrypts
each secret and reports:

- `state`: `ok`, or `undecryptable` if it doesn't decrypt;
- `data_key_version` and `wrapping_key_id`: the data key it's under, and the wrapping key that
  wraps that;
- `digest`: an HMAC of the environment, name and value, under a key derived from the wrapping key.

It never shows values. The same value gives the same digest on any Worker with the same wrapping
key, whatever its data keys, so save the JSON before a recovery or a data-key rotation and compare
the digests row by row afterwards. A wrapping-key rotation changes every digest. `summary` counts
rows and undecryptable ones, and `orphans` counts secrets with no data key or live environment to
read them by.
