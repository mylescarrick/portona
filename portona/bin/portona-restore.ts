#!/usr/bin/env bun
// Turns a Portona backup into a D1 batch that restores it, written to stdout:
//
//   portona-restore backups/2026-11-28.json > restore.json
//   cf d1 query <database-id> --batch @restore.json
//
// The batch runs as one transaction. Each backed-up secret replaces the row of
// the same environment and name; rows the backup does not hold are left
// alone. The rows stay encrypted: the Worker needs the wrapping keys their
// data keys name, which are printed to stderr. Reads format 3 (v0.7.0) only.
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
      yield* Console.error(
        [
          `${backup.format} from ${backup.created_at}`,
          `${backup.secrets.length} secrets under ${backup.data_keys.length} data keys, wrapped with ${backup.wrapping_key_ids.join(", ") || "(none)"}`,
          `${backup.environments.length} ledger rows, ${backup.federations.length} federations`,
        ].join("\n"),
      )
      yield* write(
        `${JSON.stringify(restoreBatch(backup, new Date().toISOString(), basename(file)))}\n`,
      )
    }),
  ).pipe(Command.withDescription("Write the D1 batch that restores a Portona backup")),
)
