# 06 — Save and select multiple workflows

## Goal

Keep multiple named workflows without one save replacing another. Give each workflow a stable identity and a designated default for submissions that do not specify one.

## Dependencies

Build on the current linear-chain validation, worker manifests, submission snapshots, and target locking. Slice 07 adds the tabbed editor; slice 08 uses workflow identity for run counters.

## Plan

1. Persist a collection of workflows with stable IDs, unique case-insensitive names, and one default ID. Migrate the current saved workflow into the collection as the default, preserving its canvas, name, and worker configuration.
2. Scope authoritative worker manifests by workflow ID and worker ID. Migrate existing manifests without changing queued or historical job snapshots. Workers with the same ID in different workflows must have independent settings.
3. Add API operations to list, create, update, delete, and designate the default workflow. Keep the existing single-workflow context and save paths as aliases for the default so current clients continue to work. Prevent deleting the last workflow or the current default until another default is chosen.
4. Let job submission select an optional workflow ID; otherwise resolve the designated default. Snapshot that workflow at submission, and persist its ID and name on the job for history. A later rename, edit, or deletion must not change an accepted job.
5. Add `queenctl workflows` and `queenctl submit --workflow <name-or-id>`. Names resolve unambiguously; an unknown selection fails before submission. Update the Queen planner instructions so a user-named workflow is passed explicitly, while an unspecified workflow uses the default. Preserve submission-ID replay against the original workflow snapshot; a replay that explicitly selects a different workflow must fail.

## Acceptance criteria

- Two workflows can have different chains and workers with the same IDs without sharing worker settings.
- The existing saved workflow appears after migration with the same name and configuration and is the default.
- An ordinary submission uses the default; an explicit CLI/API selection runs the requested workflow. Changing the default affects only new submissions.
- Accepted, queued, and historical jobs retain their selected workflow and submission-time snapshot after workflow edits, renames, or deletion.
- Existing single-workflow API clients and tests continue to work through the default-workflow alias.

## Verification

- Add service and CLI tests for migration, manifest isolation, CRUD/default rules, explicit selection, snapshot stability, and submission-ID replay.
- Run `npm test` and `npm run build`.
