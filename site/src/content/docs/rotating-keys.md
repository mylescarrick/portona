---
title: Rotating keys
description: Rotate an environment's data key, or the deployment's wrapping key, without downtime.
---

Portona has two kinds of key to rotate (see [Wrapping key escrow](/wrapping-key-escrow/#what-the-keys-are-for)):

- **A data key**, one per environment, encrypts that environment's secrets. Rotating it re-encrypts
  them under a new key. Do it when you suspect a database copy leaked, or on a schedule.
- **The wrapping key**, one per deployment, wraps the data keys. Rotating it re-wraps every data key
  under a new wrapping key, and leaves the secrets' ciphertexts as they are. Do it when an escrow
  recipient leaves, when the key may have leaked, or on a schedule.

Neither stops exchanges. Before either, save `/admin/api/verify` (see
[Checking every row](/backups-and-recovery/#checking-every-row)), and compare it afterwards.

## Rotating a data key

On the admin page, open **Keys** and choose **Rotate** beside the environment. Portona gives the
environment a new data key, version one higher, and re-encrypts each of its secrets under it. Each
secret keeps its version, and the old data key is deleted once no secret needs it. Or, from a
script signed in through Access:

```sh
curl -X POST https://<host>/admin/api/rotate -H 'X-Broker-Request: 1' \
  -H 'content-type: application/json' -d '{"bundle": "webapp/staging"}'
```

A secret is replaced only if it still holds exactly what was read, so a change made at the same
time is never overwritten; that change is already under the new key. The result says how many
secrets were re-encrypted and how many remain on an older key. If any remain, rotate again: it
finishes what's left before making another key.

Digests in `/admin/api/verify` depend only on the value and the wrapping key, so they don't change.

## Rotating the wrapping key

Finish each rotation before starting the next, so data keys are never under more than two wrapping
keys.

1. **Escrow and set the new key.** From the deployment repository, with one recipient's identity:

   ```sh
   op read "op://<vault>/<item>/identity" \
     | bunx --no-install portona-keys rotate --mode staging keys/<current>.json
   ```

   `rotate` recovers the current key from its escrow, checks the Worker has it and no previous key,
   then makes a new key and escrows it, as [`init`](/wrapping-key-escrow/#creating-the-key) does. It
   uses the recipients on `origin/main` today, so a recipient removed since the last key can't open
   this one. Only then does it set `PORTONA_WRAPPING_KEY` to the new key and
   `PORTONA_WRAPPING_KEY_PREVIOUS` to the current one, in one edit, which deploys a new version.
   From now on new data keys are wrapped by the new key, and data keys under the previous key still
   unwrap.

2. **Wait a few minutes** for Workers on the old version to finish.
3. **Re-wrap.** On the admin page's **Keys** view, choose **Re-wrap**. Every data key wrapped by the
   previous key is re-wrapped by the new one. Each is replaced only if it still holds the wrap that
   was read. The result says how many remain; run it again until none do.
4. **Check `/admin/api/verify`:** every secret decrypts, and each row's `wrapping_key_id` is the new
   key's. Digests change, since they're keyed by the wrapping key.
5. **Delete the previous key:**

   ```sh
   bunx --no-install cf workers secrets delete PORTONA_WRAPPING_KEY_PREVIOUS --worker <worker>
   ```

Keep the old key's escrow: backups taken before step 3 hold data keys wrapped by it, for 90 days.

## Rolling back past a rotation

A D1 Time Travel rollback, or a backup restored, from before the re-wrap brings back data keys
wrapped by the previous wrapping key. Before step 5 the Worker still reads them. After it, recover
the old key from its escrow, set it as `PORTONA_WRAPPING_KEY_PREVIOUS` again, and re-wrap.

## If the wrapping key is lost

Recover it from its escrow (see [Recovering it](/wrapping-key-escrow/#recovering-it)). Without an
escrow and a recipient's identity, every secret is lost: set a new key with `portona-keys init`
on a Worker with an empty database, and set each secret again.
