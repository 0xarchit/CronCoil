# CronCoil CLI releases

## Offline checks

Run from the repository root with Node.js 24.

```sh
npm ci
npm run check
npm test
node scripts/cli-release.mjs bundle --version 0.2.0
npm run check:cli-package
```

The build writes `.wrangler/cli-release/bundle.json`. The package check runs from an empty directory against the contents of the actual tarball and writes the verified tarball beside the bundle.

## Prepare and test a release

1. Choose a version newer than the current release and keep the CLI package and Worker bundle on that version. Build the bundle once. Keep it for the canary and stable channels. Host it at an immutable HTTPS URL that returns the file directly.
2. Generate an Ed25519 key pair for release signing and keep the private key outside the repo. Put the public PEM and the HTTPS manifest URL in a local JSON file with `publicKey` and `manifestUrl` fields.
3. Generate a candidate manifest for that exact bundle. Use `--rollback-compatible` only after checking that the prior Worker can run with the resulting SQLite schema.

```sh
node scripts/cli-release.mjs manifest --key-file ./release-key.pem --expires EXPIRY_ISO --bundle-url BUNDLE_HTTPS_URL --min-cli 0.2.1 --min-source 0.2.0 --rollback-compatible
```

Use a short future expiry and host the manifest at a separate HTTPS URL for canary verification. The signing command outputs `stable.json` even for this candidate. With `--paused`, sign a manifest that pauses future installs and updates. Previously deployed Workers keep serving their current version.

Rehearse first install and a subsequent update on a disposable Worker before signing and promoting the stable manifest. Pass `--release-config FILE` to the packed CLI for each canary command. In particular, verify:

- Wrangler login and Workers Builds trigger inspection. If Wrangler cannot read Builds, create a user-owned token in **My Profile → API Tokens** with **Workers CI Read** on the test account and pass it as `CRONCOIL_CLOUDFLARE_BUILDS_TOKEN`. The CLI uses it only to inspect Git links. Wrangler continues to handle Worker deployment.
- Fresh-machine selection, re-created Worker identity rejection, version upload by explicit active version ID, real assets and secret inheritance, and the live dashboard.
- Old job history, encrypted request credentials, proxy secrets, and pending scheduler work after upgrade and rollback. Cloudflare code rollback leaves SQLite state in place.
- Direct updates from all supported source versions and a repeat update after a failed candidate. Use one operator per Worker. The CLI checks the active deployment before switching traffic, but Cloudflare can still receive writes from another client.

Version URL testing is optional. Enable and protect Version URLs on the canary before supplying `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. Otherwise the CLI validates the candidate bindings and probes the `workers.dev` URL after promotion. CLI-managed installs require an enabled `workers.dev` URL.

The packaged public key trusts `releases/stable.json` on the repository’s main branch. Sign a manifest that points to the tested bundle under `releases/bundles/` at an immutable Git commit URL. Verify its download and SHA-256 before committing the manifest. Retain that commit in the release history. Renew the signed manifest before its expiry if the same release remains stable.

After the rehearsal passes and the maintainer approves the release, run [Stage CronCoil CLI on npm](workflows/publish-npm.yml) on `main`. The workflow reads the version from `cli/package.json`, packs and tests the tarball, saves it as an artifact, and submits those bytes to npm staging.

The workflow uses npm Trusted Publishing with GitHub OIDC. Configure the publisher on npm for owner `0xarchit`, repository `CronCoil`, workflow `publish-npm.yml`, and environment `npm-release`. The workflow stages the package for dashboard approval. [Trusted Publishing setup](https://docs.npmjs.com/trusted-publishers/)

Open **Staged Packages** on npmjs.com and approve the staged version with 2FA. Verify the public npm version before activating the stable manifest. [npm staged publishing](https://docs.npmjs.com/staged-publishing/)

Legacy Git-connected installs stay on their existing deployment flow. Keep the Worker name, SQLite Scheduler identity and encryption key when redeploying one. Use an isolated Cloudflare Preview with separate secrets for branch testing.

## December 2, 2026 rehearsal

- Packed CLI deployed release `0.2.0` to `croncoil-cli-test-3eb0f429`. Owner login, a scheduled job and its success log passed.
- Live discovery encountered an unrelated Worker whose version had no bindings. The CLI now handles that response and checks Workers in small batches. Packed regression tests cover discovery and identity checks.
- The live control plane accepted an inactive `0.2.1` upload using the packed CLI adapter. The candidate retained the Scheduler namespace, install identity and secret bindings.
- Wrangler received HTTP 403 on the Workers Builds trigger lookup. With the scoped read token, fresh-state discovery and the packed CLI dry run passed.
- Live `0.2.0 → 0.2.1 → 0.2.0 → 0.2.1` passed on the temporary Worker. Each transition preserved the Worker and installation identities, Scheduler namespace, owner login, job, and its original history. The saved job also ran successfully after each transition, confirmed through its run count with Save Write Mode enabled.

## HTTP proxy relay

Run the Node relay on a server you control and expose its `/forward` endpoint over HTTPS.

- Set `CRONCOIL_PROXY_RELAY_TOKEN` to a shared random value of at least 32 characters.
- Set `CRONCOIL_PROXY_TARGETS` to the allowed target hostnames.
- Set `CRONCOIL_HTTP_PROXIES` to a map such as `{"office":"http://proxy.example.com:3128"}`. Use HTTPS if the proxy supports it.
- Start the relay with `node --experimental-strip-types scripts/http-proxy-relay.mjs`. It listens on loopback port 8788 by default.

Set `CRONCOIL_PROXY_RELAY_URL` to the full HTTPS `/forward` URL and `CRONCOIL_PROXY_RELAY_TOKEN` to the shared value in the Worker’s secrets. Approve both hostnames in CronCoil Settings and enter `office` as the job’s **HTTP proxy name**. The relay can see the job URL, headers, and body.
