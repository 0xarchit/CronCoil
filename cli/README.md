# CronCoil CLI

Install and manage CronCoil in your own Cloudflare account. You need Node.js 24 and an enabled `workers.dev` subdomain.

## Install

```sh
npx croncoil@latest deploy
```

Sign in to Cloudflare when prompted, choose your account, and review the Worker name and dashboard URL. Save the credentials backup shown in the terminal. Open the dashboard URL and sign in with the owner token. The CLI copies it to your clipboard when supported. You can also copy `CRONCOIL_OWNER_TOKEN` from the backup.

The backup contains both `CRONCOIL_OWNER_TOKEN` and `CRONCOIL_ENCRYPTION_KEY`. Store both values in your password manager; the encryption key cannot be recovered if the backup is lost. The CLI writes the backup and its update journal as owner-only files where the operating system supports permissions, using a temporary file and atomic rename or link. On a fresh deploy it validates the saved backup before continuing and moves an unusable leftover backup aside before generating new credentials.

If a deploy or update stops while a Worker is pending verification, restore the printed credentials backup before rerunning the command. If the backup is missing or does not parse as a valid owner token and 32-byte base64 encryption key, the CLI reports the exact path and refuses to announce recovery. With no copy of the backup, those credentials cannot be recovered; remove the pending Worker or deploy again with a new Worker name. If a Worker already has a completed installation, use a new name rather than replacing it.

## Archived attempt logs

During deploy or update, the CLI asks whether to archive expired attempt logs in Workers KV (defaulting to Yes). If enabled, it creates a namespace named `croncoil-WORKER-log-archive` when needed and binds it as `CRONCOIL_LOG_ARCHIVE`. The answer is saved as `logArchive` in the CLI user config (`~/.config/croncoil/config.json`, or `%LOCALAPPDATA%\CronCoil\config.json` on Windows) and becomes the default for later prompts and unattended runs. The per-Worker config record also stores the namespace ID.

Use `--archive-kv` to enable or `--no-archive-kv` to disable without a prompt. Existing `CRONCOIL_LOG_ARCHIVE` bindings are preserved on update. To enable the archive on a Worker already on the selected release, run `update --archive-kv`.

## Reset the dashboard login token

```sh
npx croncoil@latest reset-token --worker croncoil
```

Replace `croncoil` with your Worker name. Sign in to Cloudflare with permission to edit the Worker and confirm the target. You can recover access without the old owner token. The reset signs out existing dashboard sessions and leaves your encryption key and saved jobs intact.

Save the new token from the path printed by the CLI. If a valid credentials backup is available on this machine, the CLI updates it with the replacement token. Otherwise it writes an owner-token-only file. Rerun the same command if verification is interrupted. Use `--dry-run` to check the target without resetting it.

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

Updates stage a candidate version while the current version stays live, record the pending candidate and previous deployment, then promote and verify the live dashboard and advertised scheduler readiness. If the health endpoint is unavailable, protected by Cloudflare Access, or returns incomplete evidence, the CLI reports the uncertainty, exits without declaring success, and keeps the candidate pending. Rerun the same update command to recheck the live Worker; a pending verification does not upload or promote another version. Configure `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` when the live URL is behind Cloudflare Access so both preview and live probes can authenticate.

The CLI rolls back a promoted candidate only when it can confirm the active deployment is the one it recorded and the release metadata permits rollback compatibility. A confirmed candidate failure restores the previous version when that check passes; a concurrent external deployment is never overwritten by a rollback. Cloudflare's Create Worker Deployment API has no conditional update precondition, so a narrow window remains between the final baseline read and the promotion request. Treat the CLI as the single writer for a CLI-managed Worker and avoid running another deploy or dashboard deployment at the same time. Inspect Cloudflare Deployments if the CLI reports that ownership or the active version changed.

A per-Worker lock protects cooperating CLI runs that share the same local state directory. Locks include the owner PID, hostname, timestamp, and token. A lock is recovered automatically only when it names the same host, a dead PID, a valid non-future timestamp, and a matching token after being moved aside. Malformed, foreign-host, live-owner, or future-dated locks require manual verification that the previous process stopped. `Ctrl+C` and termination signals remove temporary files, terminate active Wrangler children, and release held locks; a hard kill leaves metadata that a later run can recover conservatively.

## Help

```sh
npx croncoil@latest --help
```

For setup and troubleshooting, see the [CronCoil project guide](https://github.com/0xarchit/CronCoil#readme).
