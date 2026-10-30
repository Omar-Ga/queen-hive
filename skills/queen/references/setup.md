# Setup and first steps

## Is the service up?

`queenctl workflows` answering means the service is running. If it fails:

- **`queenctl: command not found`.** For a managed skill copy, read
  `.queen-install.json` next to `SKILL.md`: `source_root` records the app's
  repository. For a linked skill, follow `realpath` of the skill folder,
  then `../..`. Confirm `<repo>/src/cli.js` exists; if the repository has
  moved, locate it rather than guessing. Use `node <repo>/src/cli.js` in
  place of `queenctl`, or ask the user whether to run `npm link` there once.
- **The skill is missing from another agent.** `queenctl setup --detect`
  lists the agents it finds; `queenctl setup --harness <ids>` (or `--yes` for
  the detected ones) installs the skill where each one loads it, and
  `--scope local` does it for the current project only. Ask the user which
  agents they use if it is not obvious.
- **Connection refused.** The service is not running: `queenctl service start`
  runs it in the background (`status` and `stop` too). It serves the API and
  the user's canvas at `http://127.0.0.1:4174` (the port is `QUEEN_PORT`).
- **Anything else, or a first install.** `queenctl doctor` checks Node, the
  service, each worker CLI and its sign-in, workflows and skills, with a fix
  for each problem. To update Queen, pull the repository, run `npm install`
  and `npm run build`, and run `queenctl setup --yes` to repair the skill
  installs.
- **Unauthorized, or a token file is missing.** `queenctl` and the service
  must use the same `QUEEN_DATA_DIR`. Tell the user; do not create tokens.

Never restart a service that is already running: it interrupts jobs.

## Are workers available?

```sh
queenctl adapters   # which worker CLIs are installed
queenctl models     # which models each one offers
```

An adapter that is missing or not signed in cannot run workers. Signing in
happens in the user's own terminal through that CLI's login; tell the user
which one needs it.

## Is a workflow ready?

`queenctl workflows` lists them; `missing_models` marks drafts. A new user
usually needs one workflow built from a template with models chosen; see
`choosing.md`. Make the one they will use most the default
(`queenctl workflow default <workflow>`).

## What the user can ask for

When the user is new or asks what Queen can do, offer the relevant part of
this in a few lines:

- Do a coding task: describe it, and the Queen writes the work order, picks a
  workflow and runs it.
- Fix a bug, write tests first, investigate a question about the code, or
  audit a change: each has a ready-made workflow.
- Build or change workflows: add a Reviewer, swap models, add a Scout, change
  how many repair passes are allowed, add test checks.
- Keep project notes between jobs with the Memory keeper.
- Watch a job, check on old jobs, cancel one.
- Switch personality, for example to autopilot, or create a new one. The
  canvas has the same switch in its top bar.

They can also use the canvas in the browser for everything workflow-related;
changes made there and through `queenctl` are the same workflows.
