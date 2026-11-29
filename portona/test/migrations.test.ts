import { expect, test } from "bun:test"
import { startMiniflare } from "./miniflare"

const { db } = await startMiniflare()

test("a reused jti fails to insert", async () => {
  const insert = db.prepare("insert into used_jti (jti, expires_at) values (?, ?)")
  await insert.bind("jti-1", 100).run()
  await expect(insert.bind("jti-1", 200).run()).rejects.toThrow(/UNIQUE/)
})
