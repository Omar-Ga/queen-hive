# Queen-Worker MVP Roadmap

Last updated: 2026-09-22

## Resume here

1. Read `AGENTS.md`, `coding-agent-orchestration-concept.md`, and `docs/orchestration-contract.md`.
2. Run `git status --short` and `npm test`.
3. Continue the first unchecked milestone below unless the user chooses another.

## Current state

The repository has a working discovery-only vertical slice:

- A local Node service with durable SQLite jobs and private runtime artifacts.
- `queenctl submit`, `wait`, and `health`.
- One checked-in discovery workflow using the locked `agy` worker configuration.
- A repo-local queen skill for delegating read-only discovery.
- A loopback browser GUI for submitting discovery work and inspecting results.
- Dependency-free automated tests; the quota-consuming live worker test is opt-in.

The implementation workflow, workflow editor, agent registry, routing, and merge controls do not exist.

## Completed milestones

- [x] Establish the concept, project rules, orchestration contract, worker profiles, and baseline Git history.
- [x] Build and live-test the discovery service, `queenctl`, durable job storage, and `agy` adapter.
- [x] Add the queen-facing `delegate-discovery` skill and validate the queen-to-worker path.
- [x] Add the authenticated discovery GUI with workflow context, submission, status, and result evidence.

## Ordered backlog

### 1. Implementation workflow and worktree isolation — next

- [ ] Add an implementation workflow that always creates a dedicated Git worktree from current `HEAD`.
- [ ] Enforce one implementation worker per project while allowing read-only discovery jobs.
- [ ] Exclude uncommitted main-tree changes and report them as a warning.
- [ ] Return changed files, validation, diff evidence, and the worktree reference without merging or deleting it.
- [ ] Test successful edits, failure, unavailable model, permission requests, dirty main trees, and concurrent submissions.

### 2. Human review and acceptance state

- [ ] Let the GUI inspect an implementation result and diff.
- [ ] Let only the user record acceptance or rejection.
- [ ] Keep accepted work isolated; do not add automatic or queen-triggered merging.
- [ ] Define explicit, recoverable worktree cleanup behavior.

### 3. Durable job history

- [ ] List recent project jobs in the GUI with workflow, status, timestamps, and worker identity.
- [ ] Reopen any persisted result without relying only on browser local storage.
- [ ] Make running, failed, interrupted, and `needs_user_action` states understandable.

### 4. Workflow configuration

- [ ] Replace the single hard-coded workflow restriction with versioned structured workflows.
- [ ] Add GUI workflow activation and validation before adding visual composition.
- [ ] Keep workflow choice user-controlled; the queen submits work without reconstructing it.

### 5. Profiles and additional worker roles

- [ ] Add versioned environment profiles and an agent capability registry.
- [ ] Add investigation, testing, review, and repository-index workers only as concrete workflows require them.
- [ ] Preserve per-role rules, skills, tools, permissions, and reproducible hashes.

### 6. Additional products and distribution

- [ ] Test Antigravity as an interactive queen after the ChatGPT queen flow is stable.
- [ ] Add other headless coding-agent adapters behind the same app-owned boundary.
- [ ] Decide whether desktop packaging is valuable after the local web experience is proven.

## Open decisions

- What should user “acceptance” mean before merge controls exist?
- When may completed or rejected worktrees be cleaned up, and how are they recovered?
- What discovery and implementation concurrency limits should be visible or configurable?
- Should planning jobs receive a dedicated result shape instead of the discovery evidence envelope?
- When should the MVP grow from one active workflow to editable workflows?

Record resolved decisions in the orchestration contract, then update this roadmap.

## Verification commands

```sh
npm test
npm run test:live
npm run service
queenctl health
```

`npm run test:live` consumes external worker quota and remains opt-in. The service prints the one-time GUI URL on startup.
