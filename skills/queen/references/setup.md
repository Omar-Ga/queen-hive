# Setup and first steps

## Is the service up?

`queenctl jobs` answering means the service is running. If it fails:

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
  the user's app at `http://127.0.0.1:4174` (the port is `QUEEN_PORT`).
- **Anything else, or a first install.** `queenctl doctor` checks Node, the
  service, each worker CLI and its sign-in, saved workers and skills, with a fix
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

## Is there a team?

`queenctl workers` lists the workers you saved in earlier jobs; a new user has
none, and that is fine: the first job builds them (`workers.md`).
`queenctl skills` lists the warehouse skills you can give workers.

## What the user can ask for

When the user is new or asks what Queen can do, offer the relevant part of
this in a few lines:

- Do a coding task: describe it, and the Queen writes the work order, picks
  the workers, steers them and checks the result.
- Choose how the workers are arranged: the Queen in the middle relaying
  everything, workers talking to each other, a reviewer, the Queen as the
  reviewer.
- Choose models for the work and for reviewing, and skills each worker gets.
- Long runs in slices (overnight), with the plan kept in a file.
- Watch a job, check on old jobs, cancel one. The app in the browser shows each
  job's workers, the conversation and every worker's transcript.
- Switch personality, for example to autopilot, or create a new one. The app
  has the same switch in its top bar.
