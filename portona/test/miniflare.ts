import { afterAll } from "bun:test"
import { Glob } from "bun"
import { Miniflare } from "miniflare"
import { join } from "node:path"

const pkg = join(import.meta.dir, "..")

// Real workerd-backed D1 and R2 for tests, with every migration applied.
// Call once per test file; it disposes after the file's tests.
export async function startMiniflare() {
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
  await applyMigrations(db)
  return { mf, db, backups: await mf.getR2Bucket("BACKUPS") }
}

export async function applyMigrations(db: D1Database) {
  const files = [...new Glob("migrations/*.sql").scanSync({ cwd: pkg, absolute: true })].sort()
  for (const file of files) {
    const sql = (await Bun.file(file).text()).replace(/--.*$/gm, "")
    const statements = sql.split(";").filter((s) => s.trim())
    await db.batch(statements.map((s) => db.prepare(s)))
  }
}
