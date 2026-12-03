---
title: Rotating the master key
description: Move every secret to a new master key without downtime.
---

Finish each rotation before starting the next, so rows are never under more than two keys.

Generate the new key as for the first one (see [Deploying](/deploying/#master-key)), and save it
with its key id in a password manager **before** setting it. With the wrapping key set, save
`/admin/api/verify` first too (see [Checking every row](/backups-and-recovery/#checking-every-row)).

1. Set the new key as `BROKER_MASTER_KEY` and the old one as `BROKER_MASTER_KEY_PREVIOUS`, and
   deploy. New writes use the new key; old rows still decrypt.
2. Wait a few minutes for Workers on the old version to finish, since they still write with the old
   key.
3. On the admin page, re-encrypt. Rows move to the new key and keep their versions, and the result
   says how many remain on an older key. Repeat until none remain.
4. Check `/admin/api/verify`: every row shows the new key id, and every digest matches the one saved
   before. Digests depend on the value and the wrapping key, never the master key, so a rotation
   leaves them unchanged.
5. Archive the old key by id (see [Backups and recovery](/backups-and-recovery/)), then remove
   `BROKER_MASTER_KEY_PREVIOUS` and deploy.

Re-encryption replaces a row only if its version, key id and IV are unchanged, so a change made at
the same time is never overwritten. It also keeps each data-keyed copy current, by recording the
row's new IV beside it. It stops with an error at the first row that decrypts under neither key,
leaving the rows before it re-encrypted: see
[If a master key is lost](#if-a-master-key-is-lost).

## Rolling back past a rotation

A D1 Time Travel rollback, or a backup restored, from before step 3 brings rows back under the old
key, which the Worker decrypts only as `BROKER_MASTER_KEY_PREVIOUS`. Before step 5 that still works.
After it, set the archived key as the previous key again and re-encrypt. Time Travel reaches back 30
days and backups 90, which is why the old key is archived for 90 days.

## If a master key is lost

A Worker secret can't be read back, so a key with no saved copy is gone once it's replaced. Rows
under it can no longer be decrypted, by the Worker, a restore or re-encryption.

- **A secret with a current data-keyed copy, in an environment whose reads have switched to data
  keys, still reaches exchanges.** The copy needs only the wrapping key. `/admin/api/verify` shows
  such a row as `undecryptable` with its copy `ok`. Any other secret under the lost key fails its
  exchange.
- **To recover,** generate and save a new key, set it as `BROKER_MASTER_KEY` with no previous key,
  and deploy. Don't re-encrypt. Then set each secret again on the admin page: each save stores a new
  version under the new key, with a new data-keyed copy. Check `/admin/api/verify` shows every row
  and copy `ok`.
- **Backups from before** hold rows under the lost key. Their data-keyed copies still decrypt with
  the wrapping key, which is why a lost wrapping key is worse: see
  [Wrapping key escrow](/wrapping-key-escrow/).
