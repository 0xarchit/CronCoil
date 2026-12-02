# CronCoil

**A self-hosted scheduler for HTTP requests and uptime checks.**

Use CronCoil to call a webhook on a schedule, check a health endpoint, or send an alert when a service stops responding. Jobs run in your Cloudflare account, even when the dashboard is closed.

[Project website](https://0xarchit.github.io/CronCoil/) · [npm](https://www.npmjs.com/package/croncoil) · [GitHub Packages](https://github.com/users/0xarchit/packages/npm/package/croncoil) · [License](LICENSE)

## Get started

### Deploy with the CLI

You’ll need Node.js 24 or later and a Cloudflare account with a `workers.dev` subdomain. [Set up your Cloudflare subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/#configure-workersdev)

```sh
npx croncoil deploy
```

1. Sign in to Cloudflare when prompted, select your account, and name your Worker.
2. Open the credentials backup at the location printed by the CLI. Save the owner token and encryption key in your password manager.
3. Open the dashboard URL printed by the CLI and sign in with the owner token.

### Deploy from your browser

1. Open the setup page and select **Generate secrets**. Save both values in your password manager. [Open the setup page](https://0xarchit.github.io/CronCoil/#deploy)
2. Select **Deploy to Cloudflare**, connect your GitHub account, and paste the two values into the matching secret fields.
3. Open the Worker URL and sign in with your owner token.

## Schedule your first job

1. Find a public HTTPS endpoint you control, such as `https://api.example.com/health`. In **Settings → Approved destination hosts**, add its exact hostname, such as `api.example.com`, and save.
2. Go to **Jobs → New job**. Enter the endpoint URL, choose **One-time run**, and schedule it a few minutes ahead.
3. Save the job and check its last result in **Jobs** after it runs. Use **Run now** on a saved job to test it immediately.

## Features

- **Schedules** support fixed intervals, randomized intervals, cron expressions, and one-time runs. The default timezone is Asia/Kolkata. You can change it in **Settings** or for an individual job.
- **HTTP checks** let you choose expected status codes, timeouts, and retries. **Wake & Verify** checks whether a service is ready after giving it time to start.
- **Notifications** can go to a webhook, Discord, or Telegram. Use **Send test** in **Settings** to validate a destination before enabling alerts.
- **Save Write Mode** keeps detailed failure logs and run counts with fewer storage writes. It is enabled by default and is recommended for Workers Free. Turn it off in **Settings** to keep detailed logs for successful runs too.
- **HTTP proxy support** lets jobs use a proxy through a relay you control. [Set up a proxy relay](.github/CLI-RELEASE.md#http-proxy-relay)

## Update your installation

For a Worker installed with `npx croncoil deploy`, run the update command and confirm the Cloudflare account, Worker name, and proposed version.

```sh
npx croncoil@latest update
```

To inspect the target without deploying, run `npx croncoil@latest update --dry-run` from a Cloudflare session that is already signed in. Run `npx croncoil --help` to see available options.

For a Worker installed through **Deploy to Cloudflare**, deploy changes through the GitHub repository connected to that Worker. Keep the same Worker and encryption key when redeploying.

## Troubleshooting

- **A job’s URL is blocked.** Check that its exact public HTTPS hostname is listed in **Settings → Approved destination hosts**.
- **A successful run is missing from Logs.** Check its last result in **Jobs**. Save Write Mode keeps detailed failure logs by default.
- **The CLI reports missing Workers Builds access.** Set `CRONCOIL_CLOUDFLARE_BUILDS_TOKEN` to a user-owned Cloudflare API token with **Workers CI Read** for the account you selected. This lets the CLI check whether the Worker is connected to GitHub. [Token setup](.github/CLI-RELEASE.md#prepare-and-test-a-release)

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
