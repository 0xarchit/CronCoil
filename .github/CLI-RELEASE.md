# CronCoil releases

## Offline checks

Run from the repository root with Node.js 24.

```sh
npm ci
npm run check
npm test
node scripts/cli-release.mjs bundle --version 0.3.4 --min-cli 0.2.6 --min-source 0.3.3
npm run check:cli-package
```

The Worker build writes `bundle.json` and `release.json` to `.wrangler/cli-release/`. The package check runs from an empty directory against the packaged CLI.

The Check CronCoil workflow measures SQLite reads, writes, and alarm scheduling against the packaged Worker. Run `node --experimental-strip-types scripts/benchmark-dashboard.mjs` after the build to reproduce it locally. The report in `.wrangler/dashboard-benchmark.json` covers cold and warm dashboard and status requests, history pagination, and isolated idle, healthy, retry, and expired-lease alarm runs. The checks enforce read budgets and verify that dashboard reads with cleanup pending write zero rows and set zero alarms. Use `--baseline --bundle PATH --out REPORT` to collect comparable measurements from an earlier Worker bundle.

## Preview the product site

Set `CRONCOIL_CHROME` to your Chromium executable. Capture the dashboard from the checked-out Worker candidate with seeded demo jobs and retained attempts.

```sh
npm run build
node --experimental-strip-types scripts/capture-site-demo.mjs --version VERSION
```

The captures are written to `.wrangler/site-demo/`. Encode `overview.png`, `monitor.png`, `run-history.png`, and `status-page.png` as lossless WebP for the corresponding images under `site/assets/`. Use `operations.png` to review the private dashboard. Match the image dimensions in `site/index.html` if they change. Use only demo accounts, paths, and endpoints in product material.

Run `node scripts/serve-site.mjs` to preview the site. Site changes on the default branch trigger the Pages workflow. Merge those changes once the Worker release and the commands shown in the examples are available. `scripts/build-site.mjs` replaces a reused output directory cleanly; pass the repository URL explicitly when invoking it as a library, or set `GITHUB_REPOSITORY` for the CLI entry point.

## Prepare and test a Worker release

1. Enable **Release immutability** in the repository settings before publishing the first Worker release. [GitHub release immutability](https://docs.github.com/en/repositories/releasing-projects-on-github/preventing-changes-to-your-releases)
2. Run [Prepare CronCoil Worker release](workflows/prepare-worker-release.yml) on `main`. Set the Worker version, minimum CLI version, and the oldest Worker version tested for a direct upgrade. Set rollback compatibility only after verifying that the previous Worker code can run against the upgraded SQLite state.
3. Check the draft release's assets and notes, then publish it with `gh release edit vVERSION --draft=false --latest=false`. Test that exact version on disposable Workers using the candidate CLI.
4. Mark the release Latest with `gh release edit vVERSION --latest` after canary deploy and update pass. When shipping an older maintenance patch, its tag can remain selectable without replacing Latest.

Use these checks for the canary:

- Deploy on a fresh Cloudflare Worker with browser sign-in. Confirm credentials backup, dashboard login, and first scheduled job.
- Update a disposable Worker running the oldest supported source release. Confirm the Worker identity, Scheduler namespace, secrets, jobs, history, and pending work survive the update. Check failure recovery and rollback when supported.
- Exercise incidents, maintenance suppression, heartbeat pings, and public status privacy. Repeat the same healthy HTTP workload in both logging modes and compare SQLite writes. Inspect heartbeat, incident, and alarm writes independently.
- For bundles that enable public status edge caching, verify repeat GETs hit the cache and that renaming, unpublishing, deleting, and updating incidents invalidate warmed pages. Check fresh deployments and upgrades on Cloudflare, where the edge cache is available.
- Confirm `update --release VERSION` installs the requested version while the default path resolves GitHub Latest. For an unpublished CLI build, run `node cli/bin.mjs` with the same arguments.
- If Version URLs are enabled and protected, set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` for the optional dashboard-only pre-promotion check. Keep the preview probe shallow to avoid opening scheduler state there. The candidate CLI applies the same Access credentials to the live dashboard and scheduler verification after promotion.

For the first GitHub-backed release with a fresh-install baseline, verify a live deploy and an already-current update check. Rehearse the first live forward upgrade when publishing the next supported release.

Each supported release carries schema `1` metadata with `version`, `minCli`, `minSource`, and `rollbackCompatible`. New bundles advertise `schedulerHealth`. The candidate CLI checks the live dashboard and scheduler for those bundles. Older bundles keep their existing dashboard probe. Set the minimum CLI to a release with scheduler checks when making them mandatory for this Worker release. The CLI checks GitHub's SHA-256 digests for both assets, and the candidate version checks preserve the baseline compatibility flags and required exports (for example `PublicStatus` with cache enabled when `statusEdgeCache` is declared) before promotion. GitHub Releases is the approval source. Historical releases and the signed artifacts used by CLI 0.2.1 remain in the repository history. Local tooling counts SQLite rows read and written once per executed statement; benchmark values are row totals, not request counts.

Deep scheduler readiness (`/.well-known/croncoil?check=scheduler`) stays bounded to checking the jobs table and decrypting at most one stored request row and one notification row with `CRONCOIL_ENCRYPTION_KEY`; an empty store performs an encrypt/decrypt round trip with the configured key. It reports only booleans and keeps storage details out of the public response. Legacy encrypted rows remain readable, and a wrong or malformed encryption key returns `503` with `schedulerReady: false`. The CLI treats missing scheduler evidence as inconclusive rather than a confirmed failure.

### Update recovery and deployment concurrency

The CLI writes a pending-update journal before promotion and records the promoted deployment ID afterward. If live verification is unavailable, Cloudflare Access protected, or incomplete, the command exits with an uncertainty message and leaves the candidate recorded as pending verification. Rerunning `update` re-probes the active candidate instead of treating the installed version as a completed update; it does not stage or promote another version until verification or rollback resolves.

Cloudflare's Create Worker Deployment API accepts `strategy`, `versions`, `annotations`, and `code_update_strategy`; it has no conditional `If-Match` or deployment-precondition parameter. A local lock serializes cooperating CLI processes sharing one state directory, and the CLI re-reads the active deployment immediately before promotion and before rollback. A remaining single-request window still exists between the final read and deployment mutation. Treat one CLI operator as the single writer for a CLI-managed Worker, keep external Cloudflare deployments out of that window, and inspect Cloudflare Deployments if a conflict appears.

A rollback runs only when the CLI confirms that the active deployment ID and version are the ones it recorded for the promoted candidate and that release metadata sets `rollbackCompatible`. If an external deployment replaced the candidate or the ownership record is incomplete, the CLI reports that it cannot roll back safely and leaves the active deployment untouched.

Credentials backups are written atomically with owner-only permissions where supported, and the CLI validates the backup before announcing a verified deployment or recovery. A fresh deploy with no deployment record moves an invalid leftover backup aside before generating new credentials. If a pending deployment's backup is missing, unreadable, or invalid, the CLI reports the backup path and the manual recovery instructions: restore both secrets from your saved copy, or if no copy exists, remove the pending Worker or deploy again with a new Worker name because those credentials cannot be recovered.

Worker locks include PID, hostname, creation time, and a random token. A stale lock is recovered only for the same hostname with a dead PID, valid non-future timestamp, and matching token after being moved aside. Malformed, live-owner, foreign-host, or future-dated locks are refused for manual verification. Interrupt and termination handlers clean temporary directories, terminate active Wrangler child processes, and release held locks without bypassing cleanup; a hard kill leaves a lock and temporary directory that the next run can recover conservatively.

Publish CLI 0.2.6 or later before promoting a Worker release with `statusEdgeCache`. The CLI enables Workers Cache for the public status entrypoint during deployment and version upload. An existing Scheduler may run its previous code while Cloudflare applies the update. During that window, expect status responses to bypass the cache. After the Scheduler updates, published responses have a 15-second edge TTL and edits trigger a purge.

When rolling back to `0.2.2`, the previous code can continue HTTP scheduling against the additive schema. Operations views, maintenance alert suppression, heartbeat tracking, and public status are available again when the newer Worker returns. Heartbeat senders should expect their endpoint to be unavailable during the rollback.

## Publish the CLI to npm

1. Update the version in `cli/package.json` and `cli/package-lock.json` for a new CLI release.
2. Run [Stage CronCoil CLI on npm](workflows/publish-npm.yml) on `main`. The workflow checks the tarball against the current Latest Worker release and stages it using the repository's `NPM_TOKEN` secret.
3. npm staging does not make the version public; the package owner completes the 2FA approval under **Staged Packages** on npmjs.com. [npm staged publishing](https://docs.npmjs.com/staged-publishing/)
4. The `public-npm` job polls `https://registry.npmjs.org/croncoil/VERSION` until that exact version is publicly visible. The GitHub Packages mirror job depends on this gate and only publishes after public npm visibility is confirmed, so the mirror normally does not lead public npm approval. If approval takes longer than the ten-minute gate or the gate is re-run manually, re-run the failed `public-npm` and `mirror` jobs after approving. Treat the npm registry as the publication source of truth; the mirror can still lead public npm if the gate is bypassed or a public npm version is later unpublished.
5. After the gate passes, the same run verifies the staged tarball's checksum and publishes that build as `@0xarchit/croncoil` to GitHub Packages. To retry the mirror, re-run failed jobs in the staging workflow; the visibility gate is checked again.

Legacy Git-connected installs stay on their existing deployment flow. Keep their Worker name, SQLite Scheduler identity, and encryption key when redeploying. Keep CLI-managed Workers separate from Git deployments.

## HTTP proxy relay

Run the Node relay on a server you control and expose its `/forward` endpoint over HTTPS.

- Set `CRONCOIL_PROXY_RELAY_TOKEN` to a shared random value of at least 32 characters.
- Set `CRONCOIL_PROXY_TARGETS` to the allowed target hostnames.
- Set `CRONCOIL_HTTP_PROXIES` to a map such as `{"office":"http://proxy.example.com:3128"}`. Use HTTPS if the proxy supports it.
- Start the relay with `node --experimental-strip-types scripts/http-proxy-relay.mjs`. It listens on loopback port 8788 by default.

Set `CRONCOIL_PROXY_RELAY_URL` to the full HTTPS `/forward` URL and `CRONCOIL_PROXY_RELAY_TOKEN` to the shared value in the Worker’s secrets. Approve both hostnames in CronCoil Settings and enter `office` as the job’s **HTTP proxy name**. The relay can see the job URL, headers, and body.

The Worker and relay share one request-header policy. Reserved transport headers such as `host`, `connection`, `content-length`, `cookie`, `expect`, and `accept-encoding`, as well as user-supplied `authorization` and `idempotency-key`, are rejected when saving a job. Authentication and idempotency controls generate those headers instead. The relay validates header tuples, rejects duplicate header names, and rejects malformed requests before resolving or connecting. It bounds each request to 256 KiB, each upstream response to 1 MiB, eight concurrent forwards, and a 30-second deadline. Responses include `x-croncoil-proxy-error` categories: rejected configuration, destinations, tokens, and proxy names are permanent, while resolver failures, busy relay capacity, timeouts, and upstream transport errors are retryable. `SIGINT` and `SIGTERM` close active relay connections.

### Direct transport boundary

Jobs without a proxy name use the Worker runtime’s direct `fetch` transport. CronCoil validates the destination URL and checks public DNS answers with DNS-over-HTTPS before calling `fetch`, but resolution and connection setup are separate runtime operations. That validation is a policy check, not connection pinning, and it does not establish which address the runtime connects to. Use the HTTP proxy relay on infrastructure you control when connection-level egress control is required, and verify the runtime’s outbound guarantees for your Cloudflare plan before relying on them.
