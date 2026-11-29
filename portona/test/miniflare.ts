import { afterAll } from "bun:test"
import { Glob } from "bun"
import { Miniflare } from "miniflare"
import { join } from "node:path"

const pkg = join(import.meta.dir, "..")

// Real workerd-backed D1 and R2 for tests, with every migration applied, or
// those `migrations` selects by file name. Call once per test file; it
// disposes after the file's tests.
export async function startMiniflare({ migrations }: { migrations?: MigrationFilter } = {}) {
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "test",
          compatibilityDate: "2026-11-23",
          manifest: {
            mainModule: "index.mjs",
            modules: { "index.mjs": { type: "esm", contents: "export default {}" } },
          },
          env: { DB: { type: "d1" }, BACKUPS: { type: "r2" } },
        },
      },
    ],
  })
  afterAll(() => mf.dispose())

  const db = await mf.getD1Database("DB")
  await applyMigrations(db, migrations)
  return { mf, db, backups: await mf.getR2Bucket("BACKUPS") }
}

type MigrationFilter = (file: string) => boolean

export async function applyMigrations(db: D1Database, only: MigrationFilter = () => true) {
  const files = [...new Glob("migrations/*.sql").scanSync({ cwd: pkg })].sort().filter(only)
  for (const file of files.map((f) => join(pkg, f))) {
    const sql = (await Bun.file(file).text()).replace(/--.*$/gm, "")
    const statements = sql.split(";").filter((s) => s.trim())
    await db.batch(statements.map((s) => db.prepare(s)))
  }
}
