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
import { Schema } from "effect"
import { parseArgs } from "node:util"
import { BundleName } from "../src/config"
import { retireBatch } from "../src/ledger"

const { values, positionals } = parseArgs({
  options: { by: { type: "string" } },
  allowPositionals: true,
})
const [command, name] = positionals
if (command !== "retire" || !name || positionals.length !== 2 || !values.by) {
  console.error("usage: portona-ledger retire <app/environment> --by <who> > retire.json")
  process.exit(64)
}
if (!Schema.is(BundleName)(name as unknown)) {
  console.error(`portona-ledger: ${name} is not an environment name (app/environment)`)
  process.exit(64)
}
console.error(
  `Retiring ${name}: its secrets and federations will be deleted. The batch fails, changing nothing, if the ledger has no live ${name}.`,
)
console.log(JSON.stringify(retireBatch(name, new Date().toISOString(), values.by)))
