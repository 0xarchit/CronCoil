# CronCoil

**A self-hosted scheduler for HTTP requests and uptime checks.**

Use CronCoil to call a webhook on a schedule, check a health endpoint, or send an alert when a service stops responding. Jobs run in your Cloudflare account, even when the dashboard is closed.

<div align="center">
<table>
<tr><th align="center">CronCoil · launch film</th></tr>
<tr><td align="center">

https://github.com/user-attachments/assets/55960cf3-6ecf-4e91-b90c-91c5e2a185f7

</td></tr>
</table>
</div>

[Project website](https://0xarchit.github.io/CronCoil/) · [npm](https://www.npmjs.com/package/croncoil) · [GitHub Packages mirror](https://github.com/0xarchit/CronCoil/pkgs/npm/croncoil) · [Brand kit](brand/) · [License](LICENSE)

## Get started

You’ll need Node.js 24 or later and a Cloudflare account with a `workers.dev` subdomain. [Set up your Cloudflare subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/#configure-workersdev)

```sh
npx croncoil@latest deploy
```

1. Sign in to Cloudflare when prompted, select your account, and name your Worker.
2. Open the credentials backup at the location printed by the CLI. Save the owner token and encryption key in your password manager.
3. Open the dashboard URL printed by the CLI and paste your owner token to sign in. Interactive deploys copy it to your clipboard when available. You can also get it from the credentials backup.

The CLI is also mirrored as `@0xarchit/croncoil` for users who install from GitHub Packages. GitHub requires registry authentication to install the mirror. [Package and version history](https://github.com/0xarchit/CronCoil/pkgs/npm/croncoil) · [Registry setup](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-npm-registry#authenticating-to-github-packages)

## Schedule your first job

1. Find a public HTTPS endpoint you control, such as `https://api.example.com/health`.
2. Go to **Jobs → New job**. Enter the endpoint URL, approve its hostname in the editor, choose **One-time run**, and schedule it a few minutes ahead.
3. Save the job and check its last result in **Jobs** after it runs. Use **Run now** on a saved job to test it immediately.

Status Pages can show results from several jobs and heartbeat monitors. Attaching a source reuses its existing schedule and history.


## Incidents, external jobs, and status pages

- An **incident** opens for a monitored job after its failure threshold of consecutive failed runs, once each run has finished retrying, and resolves after its recovery threshold of consecutive successful runs. Set the threshold and opt in explicitly under **Monitoring** in the job editor; existing `monitor` tags and legacy monitor records remain enrolled. Open **Operations** to acknowledge incidents and page through open and resolved history.
- **Maintenance** lets you choose the monitors and the window in your workspace timezone. Checks keep running and alerts are suppressed while the window is active. A failure suppressed by maintenance is evaluated once after the window ends unless the monitor recovers first or the alert is superseded.
- **Heartbeat Monitors** tracks external tasks. Create a monitor, save its URL and token, and send an HTTP POST with a Bearer token after the external task succeeds. Monitors open a private incident when overdue and resolve it on the next ping; a ping at the deadline records both the missed and recovered events. The monitor supports custom notification destinations and per-event choices (failure and recovery), pause and resume, and recent heartbeat history. Removing a destination updates heartbeat policies, and Operations and the monitor editor explain when the selected policy will not send failure alerts.
- **Notifications** are tied to the monitor event that created them. Alerts that are superseded by a newer recovery, or whose destination changed before delivery, are suppressed instead of being sent later. Repeated-failure thresholds apply to jobs only; heartbeat monitors use failure and recovery events.
- **Status Pages** lets you create separate public pages for different services. Create a page, attach jobs or heartbeats as components, and choose explicit public labels, display order, groups and health thresholds. Publish it when it is ready. The same source can appear on multiple pages. Removing a component keeps its label on historical incidents, and resolved history is archived once the active incident store reaches capacity.
- **Public incidents** are written and updated from a status page's management screen, with optimistic revisions so stale edits are rejected. Private Operations incidents stay in the dashboard.

### How public health is calculated

Job components use recent scheduled checks for uptime, response time, and freshness. Once scheduled monitoring has results, completed manual runs also count toward consecutive failures and recovery. Configured thresholds can still show degradation after a successful check. Missing, stale, paused or blocked monitoring appears as **Unknown** with an explanation. Heartbeats use their configured deadline and grace period. Maintenance and active public incidents are reflected on the page.

Daily bars and success percentages are computed from all retained scheduled checks in the requested window, with interrupted checks reported separately from completed checks. Days without samples remain blank, and history older than the configured retention window is ignored. Response-time percentiles use up to 100 retained scheduled check timings and only appear when timings exist. The public view refreshes from cached data, so health changes can take up to about a minute to reach visitors.

The default public link uses the Worker hostname. On a domain you control, attach a [Cloudflare Worker Custom Domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) to the same Worker and use the same public path. A dedicated hostname per page needs host-to-page routing and Cloudflare hostname configuration.

## Features

- **Schedules** support fixed intervals, randomized intervals, cron expressions, and one-time runs. The default timezone is Asia/Kolkata. You can change it in **Settings** or for an individual job.
- **HTTP checks** let you choose expected status codes, timeouts, and retries. **Wake & Verify** checks whether a service is ready after giving it time to start.
- For slow direct endpoints, set **Timeout (ms)** up to `180000` (3 minutes). Enable **Wait for the complete response** if the endpoint sends headers before it finishes streaming. CronCoil discards the streamed data beyond the preview and assertion limits. **Follow redirects on the same origin** follows up to two redirects within the approved origin. HTTP proxies have separate relay limits.
- **Notifications** can go to a webhook, Discord, or Telegram. Use **Send test** in **Settings** to validate a destination before enabling alerts.
- **Save Write Mode** keeps detailed failure logs and run counts with fewer storage writes. It is enabled by default and is recommended for Workers Free. Turn it off in **Settings** to keep detailed logs for successful runs too.
- **Daily dispatch budgets** reserve up to 80,000 estimated writes per UTC day for job attempts and alert deliveries. Retries and alert delivery attempts each have a separate 500-per-day cap. Work held by a budget becomes eligible after the UTC reset. Check Cloudflare account usage for billed rows.
- **Optional attempt archive** stores expired attempt details in Workers KV and removes the hot rows after KV accepts each batch. The CronCoil CLI asks during deploy or update, creates the KV namespace, and binds `CRONCOIL_LOG_ARCHIVE` automatically; it remembers your answer in its user config, and unattended runs can use `--archive-kv` or `--no-archive-kv`. For Wrangler deployments, add a KV binding named `CRONCOIL_LOG_ARCHIVE` under the Worker’s **Bindings** and deploy the binding change. Download each batch under **Logs → Archived attempts** for 30 days after archiving. If KV is unavailable, CronCoil keeps the source rows for a later pass. Scheduling and current history continue using SQLite.
- **HTTP proxy support** lets jobs use a proxy through a relay you control. [Set up a proxy relay](.github/CLI-RELEASE.md#http-proxy-relay)

## Update your installation

For a Worker installed with the CLI, run the update command and confirm the Cloudflare account, Worker name, and proposed version.

```sh
npx croncoil@latest update
```

Type your Worker name to select it directly, or press Enter to find CronCoil Workers in the selected account. You can also pass `--worker YOUR_WORKER_NAME` on the command line.

The CLI uses the Latest Worker release from GitHub by default. To choose a published version, add `--release VERSION` to `deploy` or `update`.

```sh
npx croncoil@latest update --worker YOUR_WORKER_NAME --release VERSION
```

Replace `VERSION` with a published version number. The CLI displays the latest Worker version alongside your selection and checks whether your installed version can update directly to it. [Worker releases](https://github.com/0xarchit/CronCoil/releases)

To inspect the target without deploying, run `npx croncoil@latest update --dry-run` from a Cloudflare session that is already signed in. Run `npx croncoil@latest --help` to see available options.

Use the CLI to manage this Worker. If you connect it to Git, future builds from that repository can overwrite the CLI deployment.

Lost the dashboard login token? Run `npx croncoil@latest reset-token --worker YOUR_WORKER_NAME` with Cloudflare access to that Worker. Save the replacement from the file printed by the CLI. [Token reset guide](cli/README.md#reset-the-dashboard-login-token)

## Technical overview

<a href=".github/assets/croncoil-architecture.svg">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset=".github/assets/croncoil-architecture.svg#still">
    <img src=".github/assets/croncoil-architecture.svg" width="1040" alt="CronCoil architecture showing package distribution, the local CLI, the Cloudflare Worker and SQLite scheduler, and external services">
  </picture>
</a>

| Technology | Why CronCoil uses it |
| --- | --- |
| [Svelte 5, Vite, Tailwind CSS, and Bits UI](src/) | Build a responsive dashboard with keyboard-accessible controls and bundle it into static assets the Worker can serve. |
| [TypeScript](tsconfig.json) | Share job, schedule, and monitoring types between the dashboard and Worker. |
| [Cloudflare Workers](worker/index.ts) | Serve the dashboard and handle owner requests, external heartbeats, and public status pages in the owner’s account. |
| [SQLite-backed Durable Objects and alarms](worker/scheduler.ts) | Keep schedules, retries, credentials, and run history together. Alarms wake the scheduler when work is due, even with the dashboard closed. |
| [Node.js and Wrangler](cli/) | Run the CLI locally and use Cloudflare sign-in for deployment. Updates stage and verify a Worker version through the Cloudflare API. |
| [GitHub Actions, Releases, and Pages](.github/CLI-RELEASE.md) | Verify builds, distribute immutable Worker bundles, and host the project site separately from each installation. |
| [npm and GitHub Packages](https://github.com/0xarchit/CronCoil/pkgs/npm/croncoil) | Distribute the CLI separately from the Worker bundle so each can ship on its own schedule. |
| [Miniflare and Playwright](tests/) | Exercise Worker storage, alarms, and dashboard flows locally and in CI. |

## Troubleshooting

- **A job’s URL is blocked.** Check that its exact public HTTPS hostname is approved in **Settings → Destination security**.
- **A successful run is missing from Logs.** Open the job and select **Show history**. Save Write Mode keeps run outcomes and detailed failure logs.
- **Filtered Logs look out of date.** Select **Refresh** to rerun a search or outcome filter. Unfiltered logs refresh automatically while the page is visible.

## Security and operations

Each installation is designed for a single owner. The owner token grants dashboard access. The encryption key is required to read saved job and notification credentials, so keep its backup when updating or redeploying. Use development-only secrets when testing. [Security policy](.github/SECURITY.md)

## Contributing

Bug reports, feature requests, and pull requests are welcome. Include your CronCoil version and steps to reproduce the issue. [Open an issue](https://github.com/0xarchit/CronCoil/issues/new/choose)

Use Node.js 24 to run the project checks locally.

```sh
npm ci
npm run check
npm test
```

The contributing guide covers local development and browser tests. Please report vulnerabilities privately through the security policy. [Contributing guide](.github/CONTRIBUTING.md) · [Code of conduct](.github/CODE_OF_CONDUCT.md) · [Report a vulnerability](.github/SECURITY.md#report-a-vulnerability)

## License

CronCoil is licensed under the GNU Affero General Public License v3.0. [AGPL-3.0-only](LICENSE)

<p align="center">
  <img src="brand/croncoil-logo.svg" alt="CronCoil" width="330"><br>
  <a href="https://github.com/0xarchit/CronCoil#top">Give CronCoil a star to support the project.</a>
</p>
