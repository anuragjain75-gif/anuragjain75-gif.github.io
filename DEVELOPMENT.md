# Developing Lilamaya

Start development

npm run dev

Publish manuscripts through the Writing Desk. Its publisher sends the selected,
reviewed entry and its required resources.

For manual website maintenance, stage only the explicit maintenance paths and
check `git diff --cached --name-status` and `git diff --cached` before committing.
Keep local manuscripts, resources and recovery copies out of maintenance commits.
A manual Git commit can put a local draft or its images on public GitHub even
when Hugo omits the draft page.

## Publishing maintenance releases

Review each protected file change before updating its SHA-256 entry. Verify the
proposed release from the repository root with
`sha256sum -c scripts/publishing/release.sha256`. Keep historical release backups
and their manifests together as rollback baselines.

The `files` map in `scripts/publishing/foundation-lock.json` pins the website
inputs checked against the remote snapshot. Its `tree` records a Git tree that
contains those approved bytes. A change to publisher implementation alone does
not require new website input hashes. Check the proposed checkout and the
approved rollout branch against the file map before enabling publishing.

Close the Writing Desk before installing a reviewed maintenance checkout.
Review any outstanding publication operations before advancing the remote
branch. If the branch advances while an operation is prepared, the existing
exact-parent check requires a fresh review for any new submission. Preserve
existing journals, snapshots and captures, and reconcile an uncertain
submission through the existing recovery flow.

For a change limited to publisher implementation, the new Desk can verify the
same website input hashes before and after the maintenance commit. If a release
also changes pinned website inputs, keep publishing paused until the approved
remote bytes and the local lock match. Verify the release checksums again before
starting the updated Desk. Deploy the publisher files as one checkout so all
running publisher processes use the same workspace and locking protocol.
