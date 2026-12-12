# Archived workers

Read this only when the user asks about archived, old or missing workers.

A saved worker that was not used for a while is archived: 30 days for a named
worker, 7 for an unnamed one (the service settings `QUEEN_WORKER_ARCHIVE_DAYS`
and `QUEEN_UNNAMED_WORKER_ARCHIVE_DAYS` change that; 0 turns it off). Archiving
deletes nothing. The worker's file stays in the service's data folder, under
`saved-workers/`; it only leaves `queenctl workers`, so it stops taking space
in your context. Jobs that used it hold their own copy and are
not affected.

```sh
queenctl workers --archived          # what is archived: description, model, skills, record, date
queenctl workers show <id>           # one archived worker, with its instructions
queenctl workers restore <id>        # back in the list; its clock starts again
queenctl workers archive <id>        # archive one now
```

Helping the user:

1. List the archived workers and describe them in plain words: what each was
   for, its model and skills, how often it ran and how often its jobs ended
   done.
2. Restore only the ones the user picks. Do not restore a batch on your own.
3. A restored worker may name a model that no longer exists or a skill that
   was removed from the warehouse. Check with `queenctl models` and
   `queenctl skills` and tell the user before relying on it.

Spawning `--from` an archived worker is refused until it is restored.
Spawning a new worker with exactly the same setup as an archived one restores
that entry instead of creating a duplicate.
