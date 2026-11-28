#!/usr/bin/env bun
// Turns a Portona backup into a D1 batch that restores it, written to stdout:
//
//   portona-restore backups/2026-11-28.json > restore.json
//   cf d1 query <database-id> --batch @restore.json
//
// The batch runs as one transaction. Each backed-up secret replaces the row of
// the same bundle and name; rows the backup does not hold are left alone. The
// rows stay encrypted: the Worker needs the master keys whose ids they carry.
//
// Restoring also forgets which tokens were already used, so keep exchanges
// closed for an hour and a minute after restoring (see README).
import { Effect } from "effect"
import { restoreBatch, decodeBackup } from "../src/backup"

const [file] = process.argv.slice(2)
if (!file) {
  console.error("usage: portona-restore <backup.json>")
  process.exit(2)
}
const backup = await Effect.runPromise(decodeBackup(await Bun.file(file).text())).catch(
  (error: unknown) => {
    console.error(`portona-restore: ${file} is not a Portona backup\n${String(error)}`)
    process.exit(1)
  },
)
const keyIds = [...new Set(backup.secrets.map((row) => row.key_id))]
console.error(
  `${backup.secrets.length} secrets from ${backup.created_at}, encrypted with master key ${keyIds.join(", ") || "(none)"}`,
)
console.log(JSON.stringify(restoreBatch(backup, new Date().toISOString(), file.split("/").pop()!)))
