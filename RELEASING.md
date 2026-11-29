# Releasing CronCoil

The installer owns its Worker, secrets, scheduler database, and production branch. A release proposal becomes a deployment when that installation merges the PR and Cloudflare builds `main`.

## Configure canaries once

- Use private, disposable installations with the updater App installed under **Only select repositories**. Keep at least one canary on the previous stable release with a representative job, an encrypted request, and execution history. If possible, keep a second canary that skipped a release or was imported between tags.
- Store their comma-separated `owner/repository` names in the upstream GitHub Actions secret `CRONCOIL_CANARY_REPOSITORIES`. Follow the [installation update setup](README.md#update-an-installation-created-with-the-deploy-button) so the canaries run both the GitHub PR checks and Cloudflare builds.

## Publish, verify, and promote

1. Prepare the release commit with its version marker on `release/vMAJOR.MINOR.PATCH` and push the matching Git tag on that same commit. Confirm the [GitHub Actions checks](https://github.com/0xarchit/CronCoil/actions/workflows/check.yml) pass. Review schema changes. Keep existing migrations append-only, preserve fields older versions still read during deployment, and defer destructive cleanup to a later release after verifying compatibility.
2. Run **Distribute CronCoil release** from that release branch. It checks the tagged commit and sends proposals only to configured canaries. Leave the GitHub Release unpublished while validating the candidate.
3. On the canaries, check the PR and the Cloudflare Preview build, then merge. Confirm the Cloudflare **production** deployment succeeds from the merged commit. Sign in using the existing owner token, verify jobs and history, and confirm that an existing encrypted request executes against a controlled endpoint. Check that the alarm advances and the result appears in Logs. For schema changes, rehearse an upgrade with a pending retry and verify it reaches its expected terminal state.
4. Once all canaries pass, land the tested commit on upstream `main` and publish the stable GitHub Release from its existing tag. The Deploy to Cloudflare button imports upstream source directly, so deployable changes should reach the default branch after verification. Set the upstream Actions variable `CRONCOIL_PROMOTED_RELEASE_SHA` to the **full commit SHA** of the tag and run **Distribute CronCoil release** from upstream `main` for immediate distribution. A daily run also catches up eligible installations on the promoted release. The updater checks that the latest tag matches the approved commit and that every canary has the release marker on `main`. Each installation still reviews and merges its own proposal.

## Stop and recover

- If a canary fails, leave the release unpromoted. Set `CRONCOIL_UPDATES_PAUSED` to `true` and cancel any active distribution run if later proposals need to stop. Hold or close affected open proposals before owners merge them. Give the corrective candidate a new version and keep the prior Git tag as a baseline for canaries that already upgraded. Installations still on the previous stable version can move directly to the verified corrective release.
- For an installation already upgraded, keep the Worker identity and encryption key and prefer a forward fix that reads the schema already deployed. Verify the corrective release on a canary before promotion. A Cloudflare code rollback leaves the SQLite migrations applied. Use it only after verifying the earlier code supports the current schema and pending runs.
- Review the distribution totals. **Deferred** means an owner update PR is still open or the installation's branch moved during preparation. **Blocked** requires reviewing a source or configuration conflict. **Failed** requires checking the App installation or GitHub operation. The public run reports counts without exposing private repository identities.
