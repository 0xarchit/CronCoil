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

The build writes `.wrangler/cli-release/bundle.json`. The package check runs from an empty directory against the contents of the actual tarball and writes the verified tarball beside the bundle. The default CLI release configuration stays empty until the maintainer configures a trusted source.

## Prepare and test a release

1. Choose a version newer than the current release and build it once. Keep that bundle for the canary and stable channels. Host it at an immutable HTTPS URL that returns the file directly.
2. Generate an Ed25519 key pair for release signing and keep the private key outside the repo. Put the public PEM and the HTTPS manifest URL in a local JSON file with `publicKey` and `manifestUrl` fields.
3. Generate a candidate manifest for that exact bundle. Use `--rollback-compatible` only after checking that the prior Worker can run with the resulting SQLite schema.

```sh
node scripts/cli-release.mjs manifest --key-file ./release-key.pem --expires EXPIRY_ISO --bundle-url BUNDLE_HTTPS_URL --min-cli 0.1.0 --min-source 0.2.0 --rollback-compatible
```

Use a short future expiry and host the manifest at a separate HTTPS URL for canary verification. The signing command outputs `stable.json` even for this candidate. With `--paused`, sign a manifest that pauses future installs and updates. Previously deployed Workers keep serving their current version.

Rehearse first install and a subsequent update on a disposable Worker before signing and promoting the stable manifest. Pass `--release-config FILE` to the packed CLI for each canary command. In particular, verify:

- Wrangler login and Workers Builds trigger inspection. A scoped token needs account and Worker access plus Workers CI Read for trigger inspection.
- Fresh-machine selection, re-created Worker identity rejection, version upload by explicit active version ID, real assets and secret inheritance, and the live dashboard.
- Old job history, encrypted request credentials, proxy secrets, and pending scheduler work after upgrade and rollback. Cloudflare code rollback leaves SQLite state in place.
- Direct updates from all supported source versions and a repeat update after a failed candidate. Use one operator per Worker. The CLI checks the active deployment before switching traffic, but Cloudflare can still receive writes from another client.

Version URL testing is optional. Enable and protect Version URLs on the canary before supplying `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. Otherwise the CLI validates the candidate bindings and probes the `workers.dev` URL after promotion. CLI-managed installs require an enabled `workers.dev` URL.

After the rehearsal passes, prepare the public package with the production `release-config.json`, including the public key and stable manifest URL. Rerun packaging and publish the checked tarball from the authorized npm account or a trusted publishing workflow. Promote the already-tested bundle by signing and publishing its manifest at the stable URL. Verify the public npm package name first.

Legacy Git-connected installs stay on their existing deployment flow. Keep the Worker name, SQLite Scheduler identity and encryption key when redeploying one. Use an isolated Cloudflare Preview with separate secrets for branch testing.

## HTTP proxy relay

Run the Node relay on a server you control and expose its `/forward` endpoint over HTTPS.

- Set `CRONCOIL_PROXY_RELAY_TOKEN` to a shared random value of at least 32 characters.
- Set `CRONCOIL_PROXY_TARGETS` to the allowed target hostnames.
- Set `CRONCOIL_HTTP_PROXIES` to a map such as `{"office":"http://proxy.example.com:3128"}`. Use HTTPS if the proxy supports it.
- Start the relay with `node --experimental-strip-types scripts/http-proxy-relay.mjs`. It listens on loopback port 8788 by default.

Set `CRONCOIL_PROXY_RELAY_URL` to the full HTTPS `/forward` URL and `CRONCOIL_PROXY_RELAY_TOKEN` to the shared value in the Worker’s secrets. Approve both hostnames in CronCoil Settings and enter `office` as the job’s **HTTP proxy name**. The relay can see the job URL, headers, and body.
