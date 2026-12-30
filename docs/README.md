# Docs

Things that are set up once and then happen on their own, so they're easy to forget. Read the matching page before
changing that area.

| Page | What it covers |
|---|---|
| [database.md](database.md) | Who fills each column (database, service or nobody), id formats, soft delete, money and time |
| [migrations.md](migrations.md) | How to change the database safely, and what each migration did |
| [automatic.md](automatic.md) | What runs without code: permission sync, cache invalidation, sessions, the cache's tables |
| [logging.md](logging.md) | Where logs go (the terminal only) and how to see more or fewer |
| [known-issues.md](known-issues.md) | Open problems found in the code, with the fix for each |
| [decisions/](decisions/) | The rules for amounts, credit notes and document lifecycles, and why |

Other docs in the repo root: `README.md` (how the API works), `src/modules/README.md` (the areas, file names and rules between modules),
`AGENTS.md` (rules for AI agents).

## Keeping these up to date

- Set up something that will happen without anyone calling it (a default, a trigger, a hook, a background job)? Add a
  line to the matching page.
- Found a bug you aren't fixing now? Add it to `known-issues.md`. Fixed one? Delete its entry.
