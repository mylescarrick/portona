# Portona workspace

A Bun workspace with two packages:

- `portona/`: the engine, an OIDC secrets broker on Cloudflare Workers. Its `AGENTS.md` has the
  rules for working on it.
- `site/`: the docs and changelog, an Astro Starlight site built to static files.

Deployments, with their policies and account settings, live in their own repositories. Never add
deployment-specific values anywhere here: the repository is public.

## Commands

Run from the root:

- `bun install` installs both packages from the one `bun.lock`.
- `bun check .` typechecks both packages, after `bun run --cwd portona types` and
  `bun run --cwd site types` generate their types.
- `bun lint`, `bun fmt` and `bun test` cover the whole workspace. Do not add `check`, `lint`, `fmt`
  or `test` scripts, which would shadow the Bun built-ins. Load the `testing-portona` skill for any
  work on tests.
- `bun run --cwd site dev` serves the site; `bun run --cwd site build` builds it to `site/dist`.
- The site deploys as the assets-only Worker `portona-docs` (`site/cloudflare.config.ts`), on
  workers.dev until it gets a domain. The Release workflow's `docs` job deploys it once a release
  is published, with a Cloudflare token scoped to that one Worker, so the site changes only with a
  release. `bun run --cwd site deploy` deploys by hand; the `writing-changelog` skill says when.

## Site

- Docs pages are Markdown or MDX in `site/src/content/docs/`, listed in the sidebar in
  `site/astro.config.ts`. They describe the engine, so change them in the same commit as the code they
  describe.
- The changelog has one entry per release in `site/src/content/changelog/`. Load the
  `writing-changelog` skill when cutting a release or writing an entry.
- `site/src/styles/portona.css` maps Portona's palette and Geist fonts onto Starlight's variables.
