# Contributing to CronCoil

Start with the [local development instructions](../README.md#local-development). Use development-only secrets and public HTTPS endpoints you control.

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

## Work on the project site

The static site lives in [`site/`](../site/), separately from the Worker dashboard. Preview it over HTTP from the project root.

```sh
node scripts/serve-site.mjs
```

Open the localhost URL printed by the script. Check a desktop and mobile viewport, keyboard navigation, and reduced motion. Scroll through the run lifecycle in both directions and confirm the job marker and active station follow the page. Test the deployment helper with throwaway values. Keep asset URLs relative so the site also runs beneath a GitHub Pages project path.

## Prepare a first public release

1. Confirm the project license and public repository URL. Review the staged source for ignored files and credentials before the first push. Include the example files and lockfiles. Exclude `.env`, `.dev.vars`, `.wrangler/`, generated bundles, and saved job data.
2. Once the GitHub repository exists, enable **GitHub Actions** as its Pages source and run the [Pages workflow](workflows/pages.yml). It publishes the static site and supplies the repository URL used by the deploy helper. [Configuring the Pages publishing source](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
3. Confirm the [checks workflow](workflows/check.yml) passes and enable private vulnerability reporting.
4. Before announcing the deploy button, use the published site with a fresh test Worker. Save two generated values, check that the link only includes the public repository URL, enter the values in Cloudflare, and wait for the build. Sign in, approve a controlled endpoint, schedule a one-time job, close the dashboard, and confirm the run in Logs. Verify the browser reload path after the first run.
5. Keep the original encryption key when checking an upgrade. If the update includes SQL migrations, review the [recovery guidance](../README.md#security-and-operations) before testing rollback.

## Publish automatic updates

Register a public GitHub App with repository **Contents: Read and write** and the default **Metadata: Read** permission. Disable webhooks and leave user OAuth disabled. The app uses installation tokens. Test it on a disposable private CronCoil repository before exposing the install link. [Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)

Set these in the upstream repository's **Settings → Secrets and variables → Actions**.

| Kind | Name | Value |
| --- | --- | --- |
| Variable | `CRONCOIL_UPDATER_APP_ID` | Numeric GitHub App ID |
| Secret | `CRONCOIL_UPDATER_APP_PRIVATE_KEY` | App private key in its original PEM format |
| Variable | `CRONCOIL_UPDATER_APP_SLUG` | App slug from its GitHub install URL. Run the Pages workflow to expose the control. |

Set `version` in [`croncoil-release.json`](../croncoil-release.json), then publish a GitHub release from your account marked **Latest** and tagged `vMAJOR.MINOR.PATCH` at that commit. Keep the default branch deployable and retain prior tags. The release workflow checks the exact release before requesting installation write tokens. It updates selected private repos on `main` and leaves their Actions workflows in place. Blocked repositories remain on their current release. Public workflow logs report counts of Git updates. Check Workers Builds for deployment results. Rerunning a release skips repositories whose source is already at that version.

## Review a scheduler or storage change

- Preserve the behavior of pause, resume, Run Now, missed slots, retries, and alarms after restart.
- Review any SQL migration against both a new installation and the existing schema. Keep application migrations ordered. Explain how to recover if the upgrade fails.
- Treat all outbound effects as retryable. Test repeated requests against a controlled endpoint if a change affects idempotency.
- Keep private values in local environment files or Worker secrets. Generated assets, build output, and local Durable Object state stay out of source releases.

Report suspected security problems privately using [SECURITY.md](SECURITY.md).
