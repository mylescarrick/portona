#!/usr/bin/env bun
// Writes the D1 batch that retires an environment name, to stdout:
//
//   portona-ledger retire webapp/staging --by you@example.com > retire.json
//   cf d1 query <database-id> --batch @retire.json
//
// Retiring lets the name go: in one transaction it deletes the name's
// secrets and federations, records them in an audit row, and marks its
// ledger row retired. The name can then be configured under a new ID, and
// its old ID can never be used again. Run it when the Worker refuses an
// environment as renamed or recreated (environment_mismatch), after
// deciding that the old name's secrets should not reach whatever now holds
// it. The deleted secrets stay in R2 backups for 90 days, and a restore
// skips them.
import { Console, Effect, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { BundleName } from "../src/config"
import { retireBatch } from "../src/ledger"
import { main, write } from "./cli"

const retire = Command.make(
  "retire",
  {
    name: Argument.String("app/environment").pipe(
      Argument.withDescription("The environment name to retire"),
      Argument.withSchema(BundleName),
    ),
    by: Flag.String("by").pipe(
      Flag.withDescription("Who is retiring it, for the audit row"),
      Flag.withSchema(Schema.NonEmptyString),
    ),
  },
  Effect.fn(function* ({ name, by }) {
    yield* Console.error(
      `Retiring ${name}: its secrets and federations will be deleted. The batch fails, changing nothing, if the ledger has no live ${name}.`,
    )
    yield* write(`${JSON.stringify(retireBatch(name, new Date().toISOString(), by))}\n`)
  }),
).pipe(Command.withDescription("Write the D1 batch that retires an environment name"))

main(
  Command.make("portona-ledger").pipe(
    Command.withDescription("Retire environment names from Portona's ledger"),
    Command.withSubcommands([retire]),
  ),
)
