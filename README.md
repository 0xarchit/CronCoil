# CronCoil

CronCoil schedules HTTP requests and checks whether your websites or services are up. It runs in your Cloudflare account, even when the dashboard is closed.

## Get started

1. Open [Deploy your own](https://0xarchit.github.io/CronCoil/#deploy) and select **Generate secrets**. Save the owner token and encryption key in your password manager.
2. Select **Deploy to Cloudflare**. Connect your GitHub account and paste the two values into their matching secret fields.
3. Open the Worker URL when Cloudflare finishes. Sign in with your owner token.

CronCoil can run on the Cloudflare Workers Free plan within your account’s quotas.

## Schedule your first job

1. In **Settings**, add the exact hostname of the HTTPS endpoint you want CronCoil to call. For `https://example.com/health`, enter `example.com`.
2. In **Jobs**, select **New job**. Enter the URL and choose **One-time** to try a run a few minutes in the future.
3. Save the job. After it runs, check its last result in **Jobs** or confirm receipt at the destination.

You can also schedule fixed or random intervals, use a cron expression, or select **Run now**. The default timezone is Asia/Kolkata. Change it for all new jobs in **Settings**, or choose a different timezone for one job.

## Logs, alerts, and proxies

- **Save Write Mode** is on by default. It keeps detailed error logs and run counts. Turn it off in **Settings** if you want detailed success logs.
- Add a webhook, Discord, or Telegram destination in **Settings**. Select **Send test** to check delivery, then choose when jobs should alert you.
- Use **Wake & Verify** if a service needs time to start before it is ready to answer.
- To route a job through an HTTP proxy, set up a relay you control and enter its configured proxy name in the job editor. [Proxy relay setup](.github/CLI-RELEASE.md#http-proxy-relay)

## Install and update with the CLI

The CLI is in pre-release testing. **Deploy to Cloudflare** above is the available setup path today.

Once the CLI is published, install Node.js 24 and enable your `workers.dev` address in Cloudflare. Then run:

```sh
npx croncoil deploy
```

The CLI guides you through Cloudflare sign-in, account selection, and naming your Worker. It prints the dashboard URL and tells you where to find your credentials backup.

To update a Worker created by the CLI, run:

```sh
npx croncoil@latest update
```

Review the account, Worker name, and version before confirming. Use `npx croncoil@latest update --dry-run` to check the target first, or `npx croncoil --help` for options. CLI updates work with installs created by the CLI.

If the CLI reports missing Workers Builds access, [set up a read-only Builds token](.github/CLI-RELEASE.md#prepare-and-test-a-release) for that Cloudflare account.

## Troubleshooting

- **The job’s URL is blocked.** Check that its exact public HTTPS hostname is approved in **Settings**.
- **A successful run is missing from Logs.** Check its last result in **Jobs**. Save Write Mode keeps detailed failure logs by default.
- **You can’t sign in.** Use the owner token. The encryption key is for reading saved job credentials and must be kept when redeploying the same Worker.

[Contributing](.github/CONTRIBUTING.md) · [Report a security issue](.github/SECURITY.md) · [AGPL-3.0 license](LICENSE)
