#!/usr/bin/env bun
// Turns a Portona backup into a D1 batch that restores it, written to stdout:
//
//   portona-restore backups/2026-11-28.json > restore.json
//   cf d1 query <database-id> --batch @restore.json
//
// The batch runs as one transaction. Each backed-up secret replaces the row of
// the same bundle and name; rows the backup does not hold are left alone. The
// rows stay encrypted: the Worker needs the master keys whose ids they carry
// and, for data-keyed copies, the wrapping keys their data keys name. Both
// lists are printed to stderr. Reads formats 1 and 2.
//
// Turn on maintenance first, and follow "Recovering" in the README: restoring
// into a fresh database loses the record of used tokens.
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
const keyIds = [...new Set(backup.secrets.map((row) => row.key_id))].sort()
const v2 = backup.format === "portona-backup/2" ? backup : undefined
console.error(
  [
    `${backup.format} from ${backup.created_at}`,
    `${backup.secrets.length} secrets, encrypted with master key ${keyIds.join(", ") || "(none)"}`,
    v2
      ? `${v2.secrets_v2.length} data-keyed copies under ${v2.data_keys.length} data keys, wrapped with ${v2.wrapping_key_ids.join(", ") || "(none)"}`
      : "no data keys: format 1",
    `${backup.environments?.length ?? 0} ledger rows, ${backup.federations?.length ?? 0} federations`,
  ].join("\n"),
)
console.log(JSON.stringify(restoreBatch(backup, new Date().toISOString(), file.split("/").pop()!)))
