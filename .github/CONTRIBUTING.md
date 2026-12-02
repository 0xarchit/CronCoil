# Contributing to CronCoil

Use development-only secrets and public HTTPS endpoints you control.

## Make a change

1. Describe the problem, who it affects, and how to reproduce it. Remove tokens, request bodies, private URLs, and personal identifiers from examples.
2. Keep changes focused. Update the README or project site when a feature changes how people install or use CronCoil.
3. Run the checks for the areas you touched. Mention which platforms or browser paths you checked when submitting the change.

```sh
npm ci
npm run check
npm test
```

Set `CRONCOIL_CHROME` to an installed Chrome or Chromium executable to run the browser smoke test. The Worker integration suite uses local fixtures for HTTP, DNS, and notification delivery.

## Run the dashboard locally

Run this once to generate development-only secrets in `.dev.vars`. The first command preserves any existing file. Wrangler prints the local dashboard URL.

```sh
node -e "const {randomBytes}=require('node:crypto'); require('node:fs').writeFileSync('.dev.vars', 'CRONCOIL_OWNER_TOKEN='+randomBytes(32).toString('base64url')+'\nCRONCOIL_ENCRYPTION_KEY='+randomBytes(32).toString('base64')+'\n', {flag:'wx', mode:0o600})"
npm run dev
```

For CLI development and release checks, see [CLI releases](CLI-RELEASE.md).

## Work on the project site

The static site lives in [`site/`](../site/), separately from the Worker dashboard. Preview it over HTTP from the project root.

```sh
node scripts/serve-site.mjs
```

Open the localhost URL printed by the script. Check a desktop and mobile viewport, keyboard navigation, and reduced motion. Scroll through the run lifecycle in both directions and confirm the job marker and active station follow the page. Verify that **Copy command** copies the CLI deploy command. Keep asset URLs relative so the site also runs beneath a GitHub Pages project path.

## Prepare a first public release

1. Confirm the project license and public repository URL. Review the staged source for ignored files and credentials before the first push. Include the example files and lockfiles. Exclude `.env`, `.dev.vars`, `.wrangler/`, generated bundles, and saved job data.
2. Once the GitHub repository exists, enable **GitHub Actions** as its Pages source and run the [Pages workflow](workflows/pages.yml). [Configuring the Pages publishing source](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
3. Confirm the [checks workflow](workflows/check.yml) passes and enable private vulnerability reporting.
4. Test the published CLI deploy command with a fresh Worker and Cloudflare browser sign-in. Save the generated credentials, open the dashboard, approve a controlled endpoint, and schedule a one-time job. Close the dashboard, then reopen it and confirm the run result in Jobs.
5. Keep the original encryption key when checking an upgrade. If the update includes SQL migrations, review the [CLI release and recovery checks](CLI-RELEASE.md#prepare-and-test-a-worker-release) before testing rollback.

## Review a scheduler or storage change

- Preserve the behavior of pause, resume, Run Now, missed slots, retries, and alarms after restart.
- Review any SQL migration against both a new installation and the existing schema. Keep application migrations ordered. Explain how to recover if the upgrade fails.
- Treat all outbound effects as retryable. Test repeated requests against a controlled endpoint if a change affects idempotency.
- Keep private values in local environment files or Worker secrets. Generated assets, build output, and local Durable Object state stay out of source releases.

Report suspected security problems privately using [SECURITY.md](SECURITY.md).
