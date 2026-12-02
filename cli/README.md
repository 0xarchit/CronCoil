# CronCoil CLI

Install and update CronCoil in your own Cloudflare account. You need Node.js 24 and an enabled `workers.dev` subdomain.

## Install

```sh
npx croncoil@latest deploy
```

Sign in to Cloudflare when prompted, choose your account, and review the Worker name and dashboard URL. Save the credentials backup shown in the terminal. Open the dashboard URL and sign in with the owner token. The CLI copies it to your clipboard when supported. You can also copy `CRONCOIL_OWNER_TOKEN` from the backup.

## Update

```sh
npx croncoil@latest update
```

Enter the Worker name if you know it. Press Enter to discover CronCoil installs in the selected account. Review the installed and selected Worker versions before confirming.

```sh
npx croncoil@latest update --worker croncoil --dry-run
npx croncoil@latest update --worker croncoil --release VERSION
```

Replace `croncoil` with your Worker name and `VERSION` with a published Worker release such as `0.2.2`. Omit `--release` to select the latest Worker release from GitHub.

## Help

```sh
npx croncoil@latest --help
```

For setup and troubleshooting, see the [CronCoil project guide](https://github.com/0xarchit/CronCoil#readme).
