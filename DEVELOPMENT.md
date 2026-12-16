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

## Writing Desk startup

The Linux Mint launcher opens `http://localhost:1314/writing-desk/` directly.
The local API redirects old `/editor-test/` bookmarks on port 1314 and proxies
the canonical route to Hugo's draft-only editor page on port 1313. Preview
pages still open on port 1313 in a separate tab.

The document endpoint returns the saved manuscript, revision, connections, and
editing metadata together. Once the editor is ready, it checks the social card
for that revision in the background. Preview and Save remain available under
their existing rules. Publish, Delete, and manual social-card retry wait for an
in-flight check. A failed check leaves card freshness unknown. Publication
continues to perform its own validation. Switching the manuscript, editing, or
saving can invalidate the background result.

The library still builds its permalink map through `hugo list all`. The
generated site alone cannot prove that its pages and draft mappings reflect the
current source and configuration. A future local inventory could be emitted
from the same Hugo build, with source paths and draft flags, and used only when
the Desk can verify a complete matching build generation. If generation
freshness cannot be established, resolve the inventory through Hugo. Keep that
local cache separate from the publisher's authoritative catalog.

## Publication capture retirement

The Desk retires eligible new captures under the publisher lock after an
accepted commit reaches a verified live or failed deployment record, or after
a definitive rejection before any submission handoff. Prepared operations,
uncertain submissions, pending deployments, and unfinished removal
finalization retain their captures. Review cancellation alone leaves the
capture in place.

Retirement uses local Git objects. If the parent or an accepted commit has
not reached the local object store, the capture stays intact. After a normal
Git fetch, a subsequent publication action can retry retirement. The Desk
pins the exact objects under `refs/lilamaya/capture-evidence/`, verifies the
Git-backed bytes, and stores all remaining capture bytes in private retirement
evidence. Preserve those refs and the private `capture-retirement/` directory
alongside the journals and snapshots in backups.

A durable pending record precedes deletion. Its move to `completed/` follows
removal and synchronization of the capture directory. Interrupted retirement
resumes from the pending record. A pending or completed record prevents that
operation from using its capture for another submission. A dead retirement
lock can be reclaimed on a later publishing action or an approved operator
retry. An interrupted submission still requires explicit reconciliation.

Historical captures require separate operator approval. With the Desk
stopped, run `node scripts/publishing/retire-captures.cjs --dry-run` from the
maintenance checkout. Review each eligible operation and its evidence.
After separate approval, apply only that operation with
`node scripts/publishing/retire-captures.cjs --apply OPERATION_ID APPROVAL_HASH`.
The approval binds the inspected capture and journal state. Keep the same
approval to resume an interrupted operator retirement. A changed dry run
requires a new approval. The command uses local Git and publishing state.
