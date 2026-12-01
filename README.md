# CronCoil

CronCoil is a private HTTP scheduler and uptime monitor for one owner. Give a job a schedule, an HTTPS endpoint, and an optional readiness check. CronCoil keeps running the schedule on Cloudflare, even after you close the dashboard.

- Schedule fixed or random intervals, five-field cron in a chosen timezone, or a one-time run.
- Send custom HTTP requests, check status codes and response content, and retry failures with configurable backoff.
- Use **Wake & Verify** to give a cold endpoint time to come back before reporting a failure.
- Inspect execution history, scheduling drift, and time to readiness. Send failure, repeated-failure, or recovery alerts to Discord, Telegram, or a webhook.

## Deploy your own

Open **Deploy your own** on the project site. Generate an owner token and an encryption key, then save both somewhere private. The helper generates the values in your browser and opens Cloudflare with only the public repository URL. [Deploy your own](https://0xarchit.github.io/CronCoil/#deploy)

Select **Deploy to Cloudflare** and complete the setup in your Cloudflare account. Cloudflare creates a copy of the project in your GitHub account and reads the secret names from [`.dev.vars.example`](.dev.vars.example). Paste the two generated values into the blank secret fields. In the dashboard, these belong under the Worker's **Variables and Secrets**, where the running Worker can read them. [Cloudflare deploy buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/)

Keep the detected build command (`npm run build`) and deploy command (`npm run deploy`). Cloudflare builds the TypeScript Worker and Svelte dashboard from the npm project. The hosted flow runs the build and deployment in your Cloudflare account.

CronCoil uses one Worker with static assets and one SQLite-backed Durable Object. It can run on Workers Free within the account's quotas. You can use a `workers.dev` address. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

### Deploy with Wrangler

Install Node.js 22.12 or newer with npm. Run the following from the project root.

```sh
npm ci
npx wrangler login
```

Enable your `workers.dev` subdomain in the Cloudflare dashboard if you haven't already. Create a local `.env` file using the two names in [`.dev.vars.example`](.dev.vars.example). You can generate each value with Node.

| Worker secret | Purpose | Generator |
| --- | --- | --- |
| `CRONCOIL_OWNER_TOKEN` | Token you enter on the sign-in page | `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` |
| `CRONCOIL_ENCRYPTION_KEY` | 32-byte AES key for outbound requests and notification destinations | `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"` |

Deploy the Worker and set both secrets.

```sh
npm run deploy -- --secrets-file .env
```

If you downloaded `croncoil.env` from the site, you can pass that filename to `--secrets-file`.

Keep the production encryption key in a secure backup. Keep the same `CRONCOIL_ENCRYPTION_KEY` in `.env` for upgrades that use `--secrets-file`, or use `npm run deploy` to retain the existing configured secrets. A different key makes existing encrypted requests and destinations unreadable. To rotate access, replace the owner token in Worker secrets. That invalidates existing sessions.

Keep the Worker name and scheduler identity when updating an installation. Deploying under a new name starts a separate scheduler with its own SQLite database. Moving existing jobs and history requires a data migration.

### Test changes in a Cloudflare Preview

Keep `main` as GitHub's default branch and Cloudflare's production branch. The Wrangler configuration defines an isolated scheduler for each Cloudflare Preview. The Worker's **Settings → Build → Branch control → Enable Preview Builds** setting controls whether Cloudflare builds non-production branches. Use `npx wrangler preview` as the Preview command. [Cloudflare build branches](https://developers.cloudflare.com/workers/ci-cd/builds/build-branches/) · [Durable Object isolation](https://developers.cloudflare.com/workers/previews/resources/#durable-objects)

To open and sign in to a preview, enable Preview URLs for the Worker and set separate `CRONCOIL_OWNER_TOKEN` and `CRONCOIL_ENCRYPTION_KEY` secrets in **Previews Base** before Cloudflare creates it. The Preview uses its own jobs, settings, and history. [Preview configuration](https://developers.cloudflare.com/workers/previews/configuration/)

Enable GitHub Actions in the installation repository. If the Cloudflare import omitted `.github/workflows/check.yml`, copy the [Check CronCoil workflow](.github/workflows/check.yml) to that path in your installation's `main` branch. Verify that it runs on pull requests. Where branch protection is available, require its **app** check and an up-to-date branch before merging.

### Confirm the first run

1. Open the Worker URL, then sign in with the generated owner token.
2. Open **Settings** and approve the exact hostname of a public HTTPS endpoint you control or trust. Save settings.
3. Create a one-time job a few minutes ahead and close the dashboard.
4. Confirm receipt at the destination and check the job’s last result. **Logs** records errors with Save Write Mode enabled.

The default timezone is **Asia/Kolkata**. Choose a different default in Settings or select a timezone per job. The job editor uses that job's timezone for date inputs.

### Reduce history writes

**Save Write Mode** is on by default and recommended for Workers Free. It keeps detailed error attempts and the operational records needed for scheduling, retries, notifications, and run counts. Turn it off under **Settings → Scheduling and resources** to save detailed success logs. The change affects future attempts. Use **Send test** next to a saved notification destination to check delivery. It sends one test message without creating a job run.

### Route a job through an HTTP proxy

Run the Node relay on infrastructure you control and expose its `/forward` endpoint through HTTPS. Configure it with a shared random `CRONCOIL_PROXY_RELAY_TOKEN` of at least 32 characters, an exact hostname list in `CRONCOIL_PROXY_TARGETS`, and an alias map in `CRONCOIL_HTTP_PROXIES`. For example, `{"office":"http://proxy.example.com:3128"}` configures the `office` alias. Proxy URLs may include Basic credentials. Use an HTTPS proxy URL when your proxy supports TLS. Start the relay with `node --experimental-strip-types scripts/http-proxy-relay.mjs`. It listens on loopback port `8788` by default.

Set `CRONCOIL_PROXY_RELAY_URL` to the relay’s full HTTPS `/forward` URL and `CRONCOIL_PROXY_RELAY_TOKEN` to the shared value in the CronCoil Worker’s secrets. Approve the relay and destination hostnames in CronCoil Settings. In the job editor, enter `office` as the **HTTP proxy name**. Leave that field blank for a direct request. The relay handles the job’s request URL, headers, and body, so run it where you can trust access to those values.

## Local development

Install the prerequisites and dependencies listed above. Copy `.dev.vars.example` to `.dev.vars` and fill it with a separate pair of development secrets. Use `cp` on macOS/Linux or `Copy-Item` in PowerShell.

| Command | What it does |
| --- | --- |
| `npm run dev` | Builds the dashboard, then starts the Worker locally, usually at `http://localhost:8787` |
| `npm run check` | Generates Worker types and checks TypeScript and Svelte |
| `npm test` | Builds the dashboard and runs engine, Worker integration, and optional browser tests |
| `npm run build` | Builds the dashboard assets |
| `node scripts/serve-site.mjs` | Previews the project site and deployment helper on your machine |

Worker integration tests run the production bundle in Miniflare with SQLite and Durable Object Alarms. They use test DNS and HTTP responses. Set `CRONCOIL_CHROME` to a local Chrome or Chromium executable to include the desktop and mobile browser smoke tests.

## Architecture

```mermaid
flowchart LR
    Browser["Svelte dashboard"] --> Worker["Cloudflare Worker"]
    Static["Static assets"] --> Worker
    Worker --> Scheduler["Scheduler Durable Object"]
    Scheduler <--> SQLite[("SQLite storage")]
    Scheduler <--> Engine["TypeScript engine"]
    Alarm["Durable Object Alarm"] --> Scheduler
    Scheduler --> HTTP["Approved HTTPS endpoints"]
    Scheduler --> Alerts["Notification destinations"]
```

| Component | Responsibility |
| --- | --- |
| [`src/`](src/) | Dashboard, owner sign-in, job editor, logs, analytics, settings, and notifications |
| [`worker/index.ts`](worker/index.ts) | Session checks for private pages, static asset serving, and `/api/v1/` routing |
| [`worker/scheduler.ts`](worker/scheduler.ts) | Owner API, job and notification settings, and Durable Object entry point |
| [`worker/storage.ts`](worker/storage.ts), [`worker/queue.ts`](worker/queue.ts) | SQLite migrations, persisted delivery and execution state, alarms, claims, retries, and retention |
| [`worker/http.ts`](worker/http.ts), [`worker/outbound.ts`](worker/outbound.ts) | HTTP execution, DNS and redirect policy, response checks, and notification delivery |
| [`worker/engine.ts`](worker/engine.ts) | Croner and the TypeScript logic for schedule calculation, response assertions, and retry delays |
| [`site/`](site/) | Separate static project site and deployment helper |

Each Worker installation uses one named `Scheduler` object. Its SQLite database holds settings, sessions, jobs, encrypted requests and destinations, and execution records. The queue sets the next alarm from persisted deadlines and claims work with expiring leases. [Durable Object Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)

## Schedule and delivery behavior

| Feature | Behavior |
| --- | --- |
| Fixed interval | A day is 24 elapsed hours. Use cron to run at the same local wall-clock time each day. |
| Cron | Standard five-field expressions. When both day-of-month and day-of-week are restricted, either can match. A nonexistent local time is rejected for a date input. An ambiguous local date input uses its first occurrence. |
| Random interval | Picks a whole-minute delay in the inclusive range after creation or resuming, then after each completed scheduled run and its retries. The next run persists across restarts. **Run Now** leaves it in place. |
| Late runs | After a 60-second grace window, CronCoil skips a missed slot by default. **Run latest missed occurrence** runs at most one eligible missed slot for that job. Start dates are inclusive and expiration dates are exclusive. You can queue a manual run while the schedule is paused. |
| Wake & Verify | Sends a fresh GET and looks for a text marker in the first 64 KiB, or checks for a successful health response. Defaults to a 20-second timeout and up to three retries spaced 20 seconds apart. |
| Interrupted run | An expired lease can represent a request that reached its destination. Use the stable `Idempotency-Key` option with destinations that support deduplication. |
| Notifications | Set defaults in Settings, override them per job, or turn delivery off. Telegram supports an optional forum topic ID. A notification gets at most two delivery attempts. |

The default installation allows 100 configured jobs, five concurrent requests, 4,000 job attempts per UTC day, and seven days of history. After the daily attempt limit, CronCoil defers job processing until the next UTC day and continues to send queued alerts. The missed-run policy still applies to scheduled slots. Raising the minimum interval blocks shorter fixed and random schedules. Lowering it restores eligible schedules. The Cloudflare dashboard shows account-wide usage. Cleanup runs in batches, including when the scheduler has no active jobs. Attempts belonging to a retrying run are kept until the run finishes.

## Security and operations

- **Owner access.** Sign-in creates a secure session cookie that expires after 12 hours. The application checks origin and a session CSRF token on changes. **Settings → Owner access** can revoke all sessions.
- **Destinations.** Requests require an exact approved HTTPS hostname on the default port. CronCoil checks public A and AAAA records and, when enabled, applies the same policy to each same-origin redirect. Workers resolve the hostname separately for the actual fetch. Approve only hosts whose DNS operators you trust.
- **Response history.** Previews are off by default. When enabled for a credential-free request served directly by its destination, a preview is limited to 4 KiB with best-effort redaction. Enable it only for endpoints whose responses are safe to store.
- **Readiness text.** Job responses omit the saved readiness marker. A signed-in owner can explicitly reveal it in the job editor.
- **Upgrades.** Preserve the Worker name, Durable Object binding and class, and production encryption key. Wrangler handles the binding migration and the object applies its own versioned SQL migrations on startup. A code rollback does not reverse an application schema migration. Review schema compatibility before restoring an earlier Worker version. [SQLite storage and recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- **Recovery.** If a Cloudflare outage or quota limit interrupts the scheduler, open the signed-in dashboard after service resumes so it can reconcile its next alarm. Check logs and the destination before repeating a job that has side effects.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| The local landing page asks for a repository URL | Enter the HTTPS URL of a public GitHub repository containing CronCoil. The published project site fills this in from its Pages workflow. |
| Cloudflare cannot import the project | Confirm that the repository is public and contains `wrangler.jsonc`, `package-lock.json`, and `.dev.vars.example` at the root. Use the repository root as the build directory. |
| The Cloudflare build fails | Check the build log for the Node.js version and npm dependency installation. Run `npm ci` and `npm test` locally to reproduce the build. |
| The Worker opens but sign-in fails | Check both required secrets on the running Worker. The owner token must match this installation, and the encryption key must contain 32 bytes encoded as Base64. |
| Previously saved requests fail to decrypt after an update | Restore the original `CRONCOIL_ENCRYPTION_KEY` from your secure backup. |
| A release pull request fails with a missing `previews` block | Copy the `previews` block from the current [Wrangler configuration](wrangler.jsonc) into the pull request branch, or turn off **Enable Preview Builds** in the Worker's **Settings → Build → Branch control** and validate the pull request with **Check CronCoil**. |
| An approved endpoint is blocked | Confirm that its exact hostname is listed, it resolves to public addresses, and any redirects stay on the same HTTPS origin. |

## Contributing

See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for local checks and [SECURITY.md](.github/SECURITY.md) for reporting a vulnerability.

## License

Copyright © 2026 0xarchit. CronCoil is licensed under the [GNU Affero General Public License v3.0](LICENSE).
