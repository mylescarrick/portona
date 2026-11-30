---
name: writing-changelog
description: "Writes Portona's changelog entry for a release, with screenshots of UI changes, updates the docs the release affects, and deploys the docs site once the tag is pushed. Use when cutting a release (bumping portona/package.json's version or tagging v*), when asked to write or update the changelog, or to backfill an entry for an existing tag."
---

# Writing the changelog

Each release has one entry in `site/src/content/changelog/<tag>.mdx`, such as `v0.2.4.mdx`, with its
screenshots in a folder of the same name. The site's `/changelog/` page lists them newest first, and
each gets its own page at `/changelog/<tag>/`. Write the entry in the same commit that bumps
`portona/package.json`'s version, before the tag is pushed, so the entry ships with the release.

## Gather what changed

1. Find the previous tag with `git describe --tags --abbrev=0`, and read every commit since it with
   `git log --reverse --format='%h %s%n%b' <previous>..HEAD`. Commit bodies explain the why.
2. If a commit carries an `Amp-Thread-ID` trailer, read that thread with read_thread for the reasons
   and any screenshots it already showed. Download those with `amp files get <attachment-url>`
   instead of capturing them again.
3. Leave out changes a deployment can't notice: refactors, tests, CI, the site itself.

## Write the entry

```mdx
---
version: v0.2.4
date: 2026-12-01T03:00:00Z # when the tag is pushed, in UTC
title: Replace a secret in place # a short noun phrase for the headline change
summary: One sentence, shown in search results and link previews.
---

What changed, for someone who runs a deployment or uses a bundle, and why it matters.

![What the screenshot shows, as a sentence](./v0.2.4/phone-rows.png)
```

- Lead with the change that matters most. Use `##` sections only when a release has several areas,
  as v0.2.0 does; otherwise write a paragraph or a short list.
- Describe behaviour, not code: "each secret row has a Replace action", not "added ReplaceDialog".
  Name files only when a deployment touches them, such as `cloudflare.config.ts` or a binding.
- Call out anything a deployment must do on upgrade (a new binding, a migration, a changed default)
  first, in its own `## Upgrading` section.
- Security fixes say what was possible before and what's refused now, without a recipe for abuse.
- Link to the docs pages the release touches, such as `[Backups and recovery](/backups-and-recovery/)`.
- Never include secret values, real bundle names, account ids, audiences or emails. Everything in
  this repository is public.

## Screenshots

Add them for every change to how the admin pages look or behave. Take them from the preview harness,
which serves the built Worker with placeholder data behind a mocked Cloudflare Access:

```sh
amp orb service start admin-preview --port 8788 \
  --command 'cd /home/user/workspace/repo/portona && bun run preview:admin'
agent-browser open http://localhost:8788/admin
agent-browser set viewport 390 844 3      # phone
agent-browser screenshot /home/user/workspace/repo/site/src/content/changelog/v0.2.4/phone-rows.png
agent-browser set viewport 1280 900 2     # desktop
agent-browser screenshot /home/user/workspace/repo/site/src/content/changelog/v0.2.4/desktop-rows.png
amp orb service stop admin-preview
```

- Show the changed state, at phone and desktop width when the layout differs between them. Name
  phone captures `phone-*.png`: the site shows them at phone width rather than stretched.
- Seed any extra data the change needs in `portona/scripts/admin-preview.ts`, with placeholders only.
- Open every capture with view_media before using it, and check it shows the change and nothing
  private.
- Alt text is a sentence saying what the reader should notice.

## Update the docs

If the release changes how to deploy, operate or use Portona, update the matching page in
`site/src/content/docs/` in the same commit. The architecture and security page names the file that
enforces each safeguard; keep those names right when code moves.

## Check

Run `bun run --cwd site build`, then preview the built site and look at the new entry on
`/changelog/` and on its own page, at phone and desktop width:

```sh
amp orb service start site-preview --port 4321 --command 'cd /home/user/workspace/repo/site && bunx astro preview --port 4321'
```

## Deploy the site

The site deploys itself with the release. Once the Release workflow publishes the tarball, its
`docs` job builds the site and deploys it with a Cloudflare token scoped to the `portona-docs`
Worker alone, kept in the GitHub `docs` environment. Only the newest tag deploys, so a patch to an
older line doesn't roll the site back. Nobody's login is involved.

1. Check the Release run's `docs` job succeeded (`gh run view <id> -R mylescarrick/portona`).
2. Fetch the new entry's page on the URL that matches `site` in `site/astro.config.ts`, and check
   it returns 200 with the entry's title.
3. If the job failed, read its log. A 401 or 403 from Cloudflare means the token expired or was
   revoked: ask the user to replace it (see below). Deploy by hand only if they ask.

The token is an account-owned API token (**Manage Account** > **Account API Tokens**), scoped to
**Specified Workers**: `portona-docs`, role **Editor**. The user sets it with
`gh secret set CLOUDFLARE_API_TOKEN --env docs -R mylescarrick/portona`, typed at the prompt, never
pasted into a thread. The account ID is the `docs` environment's `CLOUDFLARE_ACCOUNT_ID` variable.

### Deploying by hand

Use a named `docs` profile from a short-lived device login scoped to Workers scripts, never an API
token. Never use `cf auth login` or `cf auth logout` here: they act on the default login, which may
be someone else's deploy login for another task. The `docs` profile is created and deleted by this
skill alone.

1. Start the login in the background from outside the repository, and wait for its code:

   ```sh
   cd ~ && env -u CLOUDFLARE_API_TOKEN /home/user/workspace/repo/portona/node_modules/.bin/cf \
     auth create docs --no-browser \
     --scopes user:read account:read offline workers-scripts.read workers-scripts.write \
     > /tmp/cf-login.log 2>&1 &
   sleep 8; cat /tmp/cf-login.log
   ```

2. Ask the user to open https://dash.cloudflare.com/oauth2/device/verify, enter the code from the
   log and approve it for the account that holds `portona-docs`. The code lasts five minutes. Set
   the thread status to the question and wait for their reply.
3. Check `cf auth whoami --profile docs` reports `authenticated: true`, then run
   `env -u CLOUDFLARE_API_TOKEN bun run --cwd site deploy -- --profile docs`.
4. Fetch the new entry's page on the URL the deploy prints, which matches `site` in
   `site/astro.config.ts`, and check it returns 200 with the entry's title.
5. Delete the profile with `cf auth delete docs`, and check `cf auth list` no longer lists it.
   Deleting removes the local copy; tell the user it may still be live at Cloudflare until it
   expires, and that they can revoke it from their Cloudflare profile.
