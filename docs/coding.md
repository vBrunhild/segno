# Coding guidelines

These rules apply to `src/`. `bun run check` enforces formatting, types and many Effect rules. This document covers what a reviewer still has to look for.

Rules marked with a source come from Effect:

- **[site]**: [Effect's code style guidelines](https://effect.website/docs/v4/code-style/guidelines)
- **[package]**: `node_modules/effect/AGENTS.md`, which matches the installed version and links to examples in `node_modules/effect/ai-docs/`

The other rules are our own.

## Layout

Put an empty line between logical units of work, for example between reading data, deciding, saving and returning. Keep lines together when they do one thing, such as a value and the check that uses it.

```ts
const workflow = workflows.get(name);
if (workflow === undefined)
  return Effect.fail(new UnknownWorkflow({ workflow: name }));

return Effect.succeed(workflow);
```

## Comments

If a comment explains what a function does or what its result means, change the name or the type. Comment only on an edge case, an external constraint or a business decision.

## Writing effects

**Write functions explicitly.** Do not pass a function by name to a combinator, and do not use `flow`. Passing it by name can erase generics, weaken type inference and make stack traces less clear. [site]

```ts
Effect.map((row) => toRun(row)); // yes
Effect.map(toRun); // no
```

This is about functions passed as arguments. An operator in a pipe, such as `Effect.orDie`, is fine.

**Use `Effect.gen` for inline code with several steps.** Add behaviour such as error handling with `.pipe` after it. [package]

**Use `Effect.fn("name")` for functions that return an effect.** Do not write a function that only wraps `Effect.gen`. [package]

- The name matches the function, for example `"Runs.submit"`. It appears in traces.
- Pass extra behaviour as further arguments to `Effect.fn`, not with `.pipe` on the function.
- Use `Effect.fnUntraced` where a trace is not useful.

**Return when you raise an error.** TypeScript then knows that the function stops there. [package]

```ts
if (!run) return yield* new RunNotFound({ id });
```

## Starting programs

**Start a process with `BunRuntime.runMain`** from `@effect/platform-bun`. It interrupts all fibers on Ctrl+C, so finalizers run. `Effect.runPromise` does not. [site]

**Use `Layer.launch` for a program that keeps running**, such as the server, and pass the result to `runMain`. [package]

Use `Effect.runPromise` only in tests and where other code needs a promise.

## Data

**Parse untrusted data with `Schema`.** This includes HTTP input, settings, database rows and model output. Do not write parsers or checks by hand. [package]

**Use the `Predicate` module for small runtime checks** instead of writing helpers such as `isString`. [package]

**Use `DateTime` instead of `Date` and `Date.now`**, so tests can control the time. [package]

**Give IDs a brand**, as `RunId` in `src/api.ts`, so one kind of ID cannot be passed as another.

## SQL

**Write queries with the `sql` template of `SqlClient`.** A value in `${}` becomes a parameter and never part of the SQL text.

```ts
sql`SELECT workflow FROM runs WHERE id = ${id}`; // sends: ... WHERE id = $1
```

**Use `sql.literal` only for fixed text from our own code**, such as a list of columns. It adds the text without a check, so never pass input to it. The same holds for `sql.unsafe`.

**Pass values as parameters on a reserved connection too.** `connection.execute` takes a plain string, so write `$1` and give the value in the list of parameters.

**Decode the rows with `Schema`.** Do not use `sql<Row>`, because TypeScript trusts that type without a check.

**Use the helpers for queries that change in shape**, for example `sql.and` for optional filters and `sql.insert` for many rows. Write short, fixed queries as plain SQL.

## Errors

**Define expected errors with `Schema.TaggedError`** and handle them by tag with `Effect.catchTag` or `Effect.catchTags`. [package]

**Keep failures the caller can act on in the error type.** Turn the others, such as a lost database connection, into defects with `Effect.orDie`.

**Throw only for mistakes in our own setup that must stop the program at the start**, such as two workflows with the same name.

## Services

**Put behaviour that others depend on in a `Context.Service`.** [package]

- The identifier contains the path of the file, for example `"segno/server/Runs"`.
- The implementation is a static `layer` on the class.
- Build small layers and combine them with `Layer.provide`. Use `Layer.provideMerge` only if the result must also expose the dependency.

**Give each external service an interface and two implementations.** This holds for each service or integration outside Segno, such as Gmail, ntfy or Jev.

- The interface uses the words of Segno, not of the vendor: `Notifier`, not `Ntfy`. It has only the functions that a workflow needs.
- The real implementation is one layer. Only this layer knows the vendor.
- The fake implementation is another layer, in the same folder. Unit tests and drafts of workflows use it. It has no network access, needs no secret, and records what it was asked to do.
- Both return the same typed errors, and a test can make the fake fail.
- Run the same contract tests on both. The fake runs in `bun test`. The real one runs with a separate command, because it needs an account.

Do not write a fake for Postgres. Tests use a temporary Postgres server, because its locks and transactions are part of what we test.

**Manage live resources with `Effect.acquireRelease` or a scoped layer**, for example connections and child processes. [package] Directories and locks that belong to a run are different, because they must survive a restart. See "Resources" in `design.md`.

## Effect or Bun

In `src/`, use the Effect module if there is one: `effect/http-api` for HTTP, `effect/sql` with `@effect/sql-pg` for Postgres, and `Config` for settings. Use Bun's APIs for the rest, and for test helpers and scripts.

## The live board

The files in `src/board` run in the browser. They use Solid 2 and no Effect, and import only types from `src/api.ts`.

- Read `node_modules/solid-js/CHEATSHEET.md` before you write a component. Solid 2 is different from Solid 1 and React.
- Put logic into files without components, such as `waterfall.ts`, and test it there.
- Give each `<For>` over data from the API a key. Without one, each answer replaces the elements, and the focus and the selected text are lost.
- Never use `innerHTML`. Solid puts text into the page as text.
- Use the skills in `.agents/skills` for the design.

## Tests

Use `bun test`. Effect's own examples use `@effect/vitest`, which we do not use.

- Test through the public interface, for example the HTTP client.
- Replace a dependency by providing another layer, not by mocking a module.