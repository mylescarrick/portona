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
import { Console, Effect } from "effect"
import { Argument, Command } from "effect/cli"
import { basename } from "node:path"
import { decodeBackup, restoreBatch } from "../src/backup"
import { fail, main, write } from "./cli"

main(
  Command.make(
    "portona-restore",
    { file: Argument.String("backup.json").pipe(Argument.withDescription("A Portona backup")) },
    Effect.fn(function* ({ file }) {
      const text = yield* Effect.tryPromise(() => Bun.file(file).text()).pipe(
        Effect.catch((error) => fail(`couldn't read ${file}\n${String(error.cause)}`)),
      )
      const backup = yield* decodeBackup(text).pipe(
        Effect.catch((error) => fail(`${file} is not a Portona backup\n${error.message}`)),
      )
      const keyIds = [...new Set(backup.secrets.map((row) => row.key_id))].sort()
      const v2 = backup.format === "portona-backup/2" ? backup : undefined
      yield* Console.error(
        [
          `${backup.format} from ${backup.created_at}`,
          `${backup.secrets.length} secrets, encrypted with master key ${keyIds.join(", ") || "(none)"}`,
          v2
            ? `${v2.secrets_v2.length} data-keyed copies under ${v2.data_keys.length} data keys, wrapped with ${v2.wrapping_key_ids.join(", ") || "(none)"}`
            : "no data keys: format 1",
          `${backup.environments?.length ?? 0} ledger rows, ${backup.federations?.length ?? 0} federations`,
        ].join("\n"),
      )
      yield* write(
        `${JSON.stringify(restoreBatch(backup, new Date().toISOString(), basename(file)))}\n`,
      )
    }),
  ).pipe(Command.withDescription("Write the D1 batch that restores a Portona backup")),
)
