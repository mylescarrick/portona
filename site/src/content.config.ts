import { docsLoader } from "@astrojs/starlight/loaders"
import { docsSchema } from "@astrojs/starlight/schema"
import { defineCollection } from "astro:content"
import { glob } from "astro/loaders"
import { z } from "astro/zod"

export const collections = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema() }),
  // One file per release, named for its tag, such as v0.2.3.mdx, with its
  // screenshots in a folder of the same name. See the writing-changelog skill.
  changelog: defineCollection({
    loader: glob({ pattern: "*.mdx", base: "./src/content/changelog" }),
    schema: z.object({
      version: z.string().regex(/^v\d+\.\d+\.\d+$/),
      date: z.coerce.date(),
      title: z.string(),
      summary: z.string(),
    }),
  }),
}
