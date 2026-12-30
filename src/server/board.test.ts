import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { PgClient } from "@effect/sql-pg";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import {
  Effect,
  Layer,
  Redacted,
  References,
  Schedule,
  Schema,
  type Scope,
} from "effect";
import { HttpClient, HttpServer } from "effect/http";
import { SqlClient } from "effect/sql";
import { CostLimit, RequestId, type RunId, Widget } from "../api.ts";
import { ChildRun } from "../child-runs.ts";
import { insertEvent } from "../run-events.ts";
import {
  evaluate,
  openPage,
  setOffline,
  waitForText,
} from "../testing/browser.ts";
import { testBundle } from "../testing/bundles.ts";
import { connect } from "../client.ts";
import { startPostgres } from "../testing/postgres.ts";
import { counts, dollars, progress, run as runLink, table } from "../widget.ts";
import { apiLayer } from "./server.ts";

setDefaultTimeout(60_000);

const TOKEN = "a-token-for-the-tests";
const encodeWidget = Schema.encodeSync(Widget);

const HOSTILE = `<img src=x onerror="window.hacked=true">`;
const FILES = {
  "/": "text/html; charset=utf-8",
  "/board.js": "text/javascript; charset=utf-8",
  "/board.css": "text/css; charset=utf-8",
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  postgres = await startPostgres();
});
afterAll(() => postgres.stop());

/** Runs a test against a server without workers. The body gets the address of the board. */
async function withBoard<A, E>(
  body: (
    url: string,
  ) => Effect.Effect<
    A,
    E,
    HttpClient.HttpClient | SqlClient.SqlClient | Scope.Scope
  >,
): Promise<A> {
  const { url } = await postgres.createDatabase();
  const layer = apiLayer({
    token: Redacted.make(TOKEN),
    defaultCostLimit: CostLimit.make(5),
    readApiKeys: Effect.succeed({}),
  }).pipe(
    Layer.provide(BunServices.layer),
    Layer.provideMerge(PgClient.layer({ url: Redacted.make(url) })),
    Layer.provideMerge(BunHttpServer.layerTest),
    Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "None")),
  );

  return Effect.runPromise(
    HttpServer.addressFormattedWith((address) => body(address)).pipe(
      Effect.scoped,
      Effect.provide(layer),
    ),
  );
}

const submit = Effect.fn("submit")(function* (workflow: string) {
  const client = yield* connect(TOKEN);
  const { name } = yield* client.workflows.deploy({
    payload: { code: testBundle(workflow) },
  });
  const { run } = yield* client.runs.submit({
    payload: {
      requestId: RequestId.make(crypto.randomUUID()),
      workflow: name,
      source: "test",
      input: { id: crypto.randomUUID() },
      again: false,
    },
  });

  return run;
});

const signInLink = Effect.fn("signInLink")(function* (url: string) {
  const client = yield* connect(TOKEN);
  const { code } = yield* client.board.createCode();

  return `${url}/#code=${code}`;
});

const countOf = (view: Bun.WebView, selector: string) =>
  evaluate<number>(
    view,
    `document.querySelectorAll(${JSON.stringify(selector)}).length`,
  );

const waitForElements = (view: Bun.WebView, selector: string, count: number) =>
  countOf(view, selector).pipe(
    Effect.repeat({
      until: (current) => current === count,
      schedule: Schedule.spaced("50 millis"),
    }),
    Effect.timeout("10 seconds"),
  );

const ACTIVITY = "[aria-label=Now] .activity";
const ROW = "[aria-label=Timeline] .entry";

const textsOf = (view: Bun.WebView, selector: string) =>
  evaluate<ReadonlyArray<string>>(
    view,
    `[...document.querySelectorAll(${JSON.stringify(selector)})].map((element) => element.innerText)`,
  );

/** Signs in, and then opens the page with this hash. */
const openBoard = Effect.fn("openBoard")(function* (url: string, hash = "#/") {
  const view = yield* openPage(yield* signInLink(url));
  yield* waitForElements(view, "nav", 1);
  yield* evaluate(view, `location.hash = ${JSON.stringify(hash)}`);

  return view;
});

/** Opens the page of a run that has the status `running`. */
const openRunningRun = Effect.fn("openRunningRun")(function* (url: string) {
  const sql = yield* SqlClient.SqlClient;
  const run = yield* submit("First");
  yield* sql`UPDATE runs SET status = 'running' WHERE id = ${run.id}`;
  const view = yield* openBoard(url, `#/runs/${run.id}`);
  yield* waitForText(view, "running");

  return { run, view };
});

/** Saves a step as the engine does. */
const saveStep = Effect.fn("saveStep")(function* (
  runId: RunId,
  name: string,
  value: unknown,
) {
  const sql = yield* SqlClient.SqlClient;
  const message = JSON.stringify({ name, attempt: 1 });
  const reply = JSON.stringify({
    _tag: "Success",
    value: { _tag: "Complete", exit: { _tag: "Success", value } },
  });

  yield* sql`
    WITH next AS (SELECT count(*) + 1 AS id FROM runs_v1_messages), message AS (
      INSERT INTO runs_v1_messages (id, request_id, shard_id, entity_type, entity_id, kind, tag, payload)
      SELECT id, id, 'shard', 'Workflow/tests/First', ${runId}, 0, 'activity', ${message} FROM next
    )
    INSERT INTO runs_v1_replies (id, request_id, kind, payload)
    SELECT id, id, 0, ${reply} FROM next
  `;
});

const stepStarted = (step: string) => ({ _tag: "StepStarted", step }) as const;

const stepEnded = (step: string, failure: string | null = null) =>
  ({ _tag: "StepEnded", step, failure }) as const;

/** Hostile text stays text. */
const expectNoHtml = Effect.fn("expectNoHtml")(function* (view: Bun.WebView) {
  yield* waitForText(view, HOSTILE);

  expect(
    yield* evaluate<unknown>(
      view,
      "[document.querySelectorAll('img').length, typeof window.hacked]",
    ),
  ).toEqual([0, "undefined"]);
});

test("the files of the board need no token, and the API does", () =>
  withBoard(() =>
    Effect.gen(function* () {
      for (const [path, contentType] of Object.entries(FILES)) {
        const { status, headers } = yield* HttpClient.get(path);

        expect(status).toBe(200);
        expect(headers).toMatchObject({
          "content-type": contentType,
          "content-security-policy": expect.stringContaining(
            "default-src 'none'; script-src 'self'",
          ),
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "cache-control": "no-cache",
        });
      }

      expect((yield* HttpClient.get("/runs")).status).toBe(401);
    }),
  ));

test("a link signs in once, and a reload keeps the token", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      yield* submit("First");
      const link = yield* signInLink(url);

      const view = yield* openPage(link);
      yield* waitForText(view, "First");
      expect(yield* evaluate<string>(view, "location.href")).toBe(`${url}/#/`);
      yield* Effect.promise(() => view.reload());
      yield* waitForText(view, "First");

      yield* evaluate(view, "localStorage.clear()");
      yield* evaluate(view, `location.href = ${JSON.stringify(link)}`);
      yield* waitForText(view, "This link was already used or is too old");
      yield* waitForText(view, "Run segno board to sign in");
      expect(
        yield* evaluate<string>(view, "document.body.innerText"),
      ).not.toContain("First");
    }),
  ));

test("without the right token, the page tells how to sign in", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const view = yield* openPage(url);
      yield* waitForText(view, "Run segno board to sign in");
      expect(
        yield* evaluate<number>(
          view,
          "performance.getEntriesByType('resource').filter(({ name }) => name.includes('/runs')).length",
        ),
      ).toBe(0);
      expect(
        yield* evaluate<number>(
          view,
          "document.querySelectorAll('input').length",
        ),
      ).toBe(0);

      yield* evaluate(view, "localStorage.setItem('segno-token', 'wrong')");
      yield* Effect.promise(() => view.reload());
      yield* waitForText(view, "The server refused the token");
      yield* waitForText(view, "Run segno board to sign in");
      expect(yield* evaluate<number>(view, "localStorage.length")).toBe(0);
    }),
  ));

test("a code for the board needs the token", () =>
  withBoard(() =>
    Effect.gen(function* () {
      const { status } = yield* HttpClient.post("/board/codes");

      expect(status).toBe(401);
    }),
  ));

test("the list shows new runs, also after a lost connection", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      yield* submit("First");
      const view = yield* openBoard(url);
      yield* waitForText(view, "First");

      yield* setOffline(view, true);
      yield* waitForText(view, "No connection to the server");
      yield* submit("Second");
      const offline = yield* evaluate<string>(view, "document.body.innerText");
      expect(offline).toContain("First");
      expect(offline).not.toContain("Second");

      yield* setOffline(view, false);
      yield* waitForText(view, "Second");
      expect(
        yield* evaluate<string>(view, "document.body.innerText"),
      ).not.toContain("No connection");
    }),
  ));

test("an update of the list keeps the focus", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const run = yield* submit("First");
      const view = yield* openBoard(url);
      yield* waitForText(view, "First");
      yield* evaluate(view, "document.querySelector('nav a.name').focus()");

      yield* submit("Second");
      yield* waitForText(view, "Second");
      yield* Effect.sleep("2500 millis");

      expect(yield* evaluate<string>(view, "document.activeElement.hash")).toBe(
        `#/runs/${run.id}`,
      );
    }),
  ));

test("a run that ends moves down and keeps the focus", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* submit("First");
      const second = yield* submit("Second");
      const view = yield* openBoard(url);
      yield* waitForText(view, "Second");
      yield* evaluate(view, "document.querySelector('nav a.name').focus()");

      yield* sql`UPDATE runs SET status = 'succeeded', ended_at = now() WHERE id = ${second.id}`;
      yield* waitForElements(view, "nav .succeeded.row", 1);

      expect(
        yield* evaluate<unknown>(
          view,
          "[document.activeElement.hash, document.querySelector('nav a.name').textContent]",
        ),
      ).toEqual([`#/runs/${second.id}`, "First"]);
    }),
  ));

test("the page of a run shows its widgets as text", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { run: parent, view } = yield* openRunningRun(url);
      const child = yield* submit("Second");
      yield* sql`UPDATE runs SET parent_id = ${parent.id} WHERE id = ${child.id}`;
      yield* sql`
        INSERT INTO child_runs (parent_id, name, workflow, input, again, run_id)
        VALUES (${parent.id}, 'page 1', 'tests/Second', '{}', false, ${child.id})
      `;

      const show = (name: string, widget: Widget) => sql`
        INSERT INTO widgets (run_id, name, widget, shown)
        VALUES (${parent.id}, ${name}, ${JSON.stringify(encodeWidget(widget))}::text::json, 1)
        ON CONFLICT (run_id, name) DO UPDATE SET widget = excluded.widget
      `;

      yield* show("pages", counts([{ label: "Merged", value: 1387 }]));
      yield* show(
        "budget",
        progress({ label: "Today", value: 2.29, limit: 30, unit: "dollars" }),
      );
      yield* show(
        "set aside",
        table({
          columns: ["Page", "Reason", "Cost"],
          rows: [
            [runLink(ChildRun.make("page 1")), HOSTILE, dollars(0.5)],
            [runLink(ChildRun.make("not started")), "Slow", dollars(1)],
          ],
        }),
      );
      yield* waitForElements(view, ".widget", 3);
      yield* waitForElements(view, ".widget a", 1);
      yield* expectNoHtml(view);

      expect(yield* textsOf(view, ".widget dl")).toEqual([
        "Merged\n1,387",
        "Today\n$2.29 of $30.00",
      ]);
      expect(yield* textsOf(view, ".widget td")).toEqual([
        "page 1",
        HOSTILE,
        "$0.50",
        "not started",
        "Slow",
        "$1.00",
      ]);
      expect(
        yield* evaluate<ReadonlyArray<string>>(
          view,
          "[...document.querySelectorAll('.widget a')].map(({ hash }) => hash)",
        ),
      ).toEqual([`#/runs/${child.id}`]);

      yield* evaluate(view, "document.querySelector('.widget a').focus()");
      yield* show("pages", counts([{ label: "Merged", value: 1388 }]));
      yield* waitForText(view, "1,388");
      expect(yield* evaluate<string>(view, "document.activeElement.hash")).toBe(
        `#/runs/${child.id}`,
      );
    }),
  ));

test("a run links to the child runs that it waits for", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* submit("First");
      const child = yield* submit("Second");
      yield* sql`UPDATE runs SET status = 'suspended' WHERE id = ${parent.id}`;
      yield* sql`UPDATE runs SET parent_id = ${parent.id} WHERE id = ${child.id}`;
      yield* sql`
        INSERT INTO child_runs (parent_id, name, workflow, input, again, run_id) VALUES
          (${parent.id}, 'awaited', 'tests/Second', '{}', false, ${child.id}),
          (${parent.id}, 'not started', 'tests/Second', '{}', false, NULL),
          (${parent.id}, 'other', 'tests/Second', '{}', false, NULL)
      `;
      yield* sql`
        INSERT INTO child_run_waits (parent_id, name, runs)
        VALUES (${parent.id}, 'wait', '["awaited", "not started"]')
      `;

      const view = yield* openBoard(url);
      const linkOf = `[...document.querySelectorAll('a')].find((link) => link.className === '' && link.textContent === 'awaited')`;

      for (const hash of ["#/", `#/runs/${parent.id}`]) {
        yield* evaluate(view, `location.hash = ${JSON.stringify(hash)}`);
        yield* waitForElements(view, "main h1", hash === "#/" ? 0 : 1);
        yield* waitForText(view, "Waits for awaited, not started");

        expect(
          yield* evaluate<string>(view, "document.body.innerText"),
        ).not.toContain("other");
        expect(yield* evaluate<string>(view, `${linkOf}.hash`)).toBe(
          `#/runs/${child.id}`,
        );
      }

      yield* sql`UPDATE runs SET status = 'succeeded', ended_at = now() WHERE id = ${child.id}`;
      yield* evaluate(view, `${linkOf}.click()`);
      yield* waitForText(view, "tests/Second · started by First");
      yield* waitForText(view, "succeeded");
    }),
  ));

test("the list shows what a run waits for", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const first = yield* submit("First");
      const second = yield* submit("Second");
      yield* sql`UPDATE runs SET status = 'running' WHERE id = ${first.id}`;
      yield* sql`INSERT INTO approvals (run_id, name) VALUES (${first.id}, 'merge')`;
      yield* sql`UPDATE runs SET status = 'suspended' WHERE id = ${second.id}`;
      yield* sql`INSERT INTO model_requests (id, run_id, step, cost) VALUES (${crypto.randomUUID()}, ${second.id}, 'a', 5)`;

      const view = yield* openBoard(url);
      yield* waitForText(view, "Waits for approval of merge");
      yield* waitForText(view, "Waits for a higher cost limit");
      yield* waitForText(view, "2 need you");

      yield* sql`UPDATE runs SET status = 'failed', ended_at = now()`;
      yield* waitForText(view, "Failed after");
      const text = yield* evaluate<string>(view, "document.body.innerText");
      expect(text).not.toContain("Waits for");
      expect(text).not.toContain("need you");
      expect(text).toContain("$5.00");
    }),
  ));

test("a workflow name with HTML stays text", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const run = yield* submit("First");
      yield* sql`UPDATE runs SET workflow = ${HOSTILE} WHERE id = ${run.id}`;

      yield* expectNoHtml(yield* openBoard(url));
    }),
  ));

test("the page of a run follows its steps", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { run, view } = yield* openRunningRun(url);

      yield* insertEvent(run.id, stepStarted("build"));
      yield* waitForElements(view, ACTIVITY, 1);
      const [before] = yield* textsOf(view, ACTIVITY);
      yield* Effect.sleep("2500 millis");
      const [after] = yield* textsOf(view, ACTIVITY);
      expect(after).toContain("build");
      expect(after).not.toBe(before);

      yield* insertEvent(run.id, stepEnded("build"));
      yield* waitForElements(view, ACTIVITY, 0);

      yield* insertEvent(run.id, stepStarted("check"));
      yield* waitForElements(view, ACTIVITY, 1);
      yield* Effect.gen(function* () {
        yield* insertEvent(run.id, {
          _tag: "Ended",
          status: "succeeded",
          failure: null,
        });
        yield* sql`UPDATE runs SET status = 'succeeded', result = '{"pages": 3}', ended_at = now() WHERE id = ${run.id}`;
      }).pipe(sql.withTransaction);
      yield* waitForText(view, '"pages": 3');
      expect(yield* countOf(view, ACTIVITY)).toBe(0);
      expect(yield* textsOf(view, ROW)).toEqual([
        expect.stringMatching(/^build\s+\d+ s$/),
        expect.stringMatching(/^check\s+—\s+interrupted$/),
      ]);

      const countRequests = evaluate<number>(
        view,
        "performance.getEntriesByType('resource').filter(({ name }) => name.includes('/runs/')).length",
      );
      const requests = yield* countRequests;
      yield* Effect.sleep("2500 millis");
      expect(yield* countRequests).toBe(requests);
    }),
  ));

test("a run with many events shows its last steps first", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const run = yield* submit("First");
      yield* sql`
        INSERT INTO run_events (run_id, number, event)
        SELECT ${run.id}, number, CASE number % 2
          WHEN 1 THEN json_build_object('_tag', 'StepStarted', 'step', 'step-' || (number + 1) / 2)
          ELSE json_build_object('_tag', 'StepEnded', 'step', 'step-' || number / 2, 'failure', NULL)
        END
        FROM generate_series(1, 2500) AS number
      `;
      yield* sql`UPDATE runs SET event_count = 2500 WHERE id = ${run.id}`;

      const view = yield* openBoard(url, `#/runs/${run.id}`);
      yield* waitForText(view, "step-1250");
      expect(yield* countOf(view, ROW)).toBe(200);

      yield* clickButton(view, "1050 earlier");
      yield* waitForElements(view, ROW, 1_250);
    }),
  ));

test("the page of a run shows the events of a lost connection once", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const { run, view } = yield* openRunningRun(url);
      yield* insertEvent(run.id, stepStarted("build"));
      yield* waitForElements(view, ACTIVITY, 1);

      yield* setOffline(view, true);
      yield* waitForText(view, "No connection to the server");
      yield* insertEvent(run.id, stepEnded("build"));
      yield* insertEvent(run.id, stepStarted("check"));
      yield* setOffline(view, false);
      yield* waitForElements(view, ROW, 2);

      expect(yield* textsOf(view, ACTIVITY)).toEqual([
        expect.stringContaining("check"),
      ]);
    }),
  ));

test("the page shows the conversation of an agent", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const { run, view } = yield* openRunningRun(url);
      yield* saveStep(run.id, "agent/worker/fix #1/prompt", "Fix the page.");
      yield* saveStep(run.id, "agent/worker/fix #1/1/request", {
        prompt: {
          content: [
            {
              role: "assistant",
              content: [
                { type: "text", text: "I read the page." },
                { type: "tool-call", name: "look", params: { at: "a.ts" } },
              ],
            },
          ],
        },
      });
      yield* saveStep(run.id, "agent/worker/fix #1/1/tool/0", {
        isFailure: false,
        result: HOSTILE,
      });
      yield* insertEvent(run.id, {
        _tag: "RequestStarted",
        agent: "worker",
        ask: "fix #1",
        turn: 1,
        model: "radius/model-a",
      });

      yield* waitForText(view, "fix #1 · turn 1 · radius/model-a");
      yield* Effect.promise(() => view.click("[aria-label=Timeline] summary"));
      yield* waitForText(view, "look");
      yield* evaluate(
        view,
        "document.querySelectorAll('.conversation details').forEach((turn) => (turn.open = true))",
      );
      yield* waitForText(view, "Fix the page.");
      yield* waitForText(view, "I read the page.");
      yield* waitForText(view, '"at": "a.ts"');
      yield* expectNoHtml(view);

      yield* Effect.sleep("2500 millis");
      expect(
        yield* evaluate<string>(view, "document.body.innerText"),
      ).toContain("I read the page.");
    }),
  ));

test("a new turn keeps the scroll position of a result", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const { run, view } = yield* openRunningRun(url);
      const saveTurn = Effect.fn("saveTurn")(function* (turn: number) {
        yield* saveStep(run.id, `agent/worker/fix #1/${turn}/request`, {
          prompt: {
            content: [
              {
                role: "assistant",
                content: [
                  { type: "tool-call", name: "look", params: { at: turn } },
                ],
              },
            ],
          },
        });
        yield* saveStep(run.id, `agent/worker/fix #1/${turn}/tool/0`, {
          isFailure: false,
          result: "a line\n".repeat(500),
        });
        yield* insertEvent(run.id, {
          _tag: "RequestStarted",
          agent: "worker",
          ask: "fix #1",
          turn,
          model: "radius/model-a",
        });
      });
      const scrollTop = evaluate<number>(
        view,
        "document.querySelector('.conversation h4.scrolled + pre').scrollTop",
      );
      const loads = evaluate<number>(
        view,
        "performance.getEntriesByType('resource').filter(({ name }) => name.includes('/conversation?')).length",
      );

      yield* saveStep(run.id, "agent/worker/fix #1/prompt", "Fix the page.");
      yield* saveTurn(1);
      yield* waitForText(view, "fix #1 · turn 1 · radius/model-a");
      yield* Effect.promise(() => view.click("[aria-label=Timeline] summary"));
      yield* waitForElements(view, ".conversation details", 2);
      yield* evaluate(
        view,
        `(() => {
          const turn = document.querySelectorAll(".conversation details")[1];
          turn.open = true;
          const title = [...turn.querySelectorAll("h4")].at(-1);
          title.classList.add("scrolled");
          title.nextElementSibling.scrollTop = 100;
        })()`,
      );
      expect(yield* scrollTop).toBe(100);

      const loadsBefore = yield* loads;
      yield* Effect.sleep("2500 millis");
      expect(yield* loads).toBe(loadsBefore);
      expect(yield* scrollTop).toBe(100);

      yield* saveTurn(2);
      yield* waitForElements(view, ".conversation details", 3);
      expect(yield* scrollTop).toBe(100);
    }),
  ));

const clickButton = (view: Bun.WebView, title: string, parent = "main") =>
  evaluate<void>(
    view,
    `[...document.querySelectorAll('${parent} button')].find((button) => button.textContent === ${JSON.stringify(title)}).click()`,
  );

const dialogText = (view: Bun.WebView) =>
  evaluate<string | null>(
    view,
    "document.querySelector('dialog')?.innerText ?? null",
  );

const waitForNoDialog = (view: Bun.WebView) =>
  dialogText(view).pipe(
    Effect.repeat({
      until: (text) => text === null,
      schedule: Schedule.spaced("50 millis"),
    }),
    Effect.timeout("10 seconds"),
  );

const dialogFacts = (view: Bun.WebView) =>
  evaluate<ReadonlyArray<string>>(
    view,
    "[...document.querySelectorAll('dialog dt')].map((name) => name.textContent + ': ' + name.nextElementSibling.textContent)",
  );

test("a confirmation shows only facts from Segno", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { run, view } = yield* openRunningRun(url);
      yield* sql`INSERT INTO approvals (run_id, name) VALUES (${run.id}, 'merge')`;
      yield* insertEvent(run.id, stepEnded("build", "text of an agent"));
      yield* waitForText(view, "text of an agent");
      yield* waitForText(view, "Approve merge");

      const facts = [
        "Workflow: tests/First",
        `Run: ${run.id}`,
        "Status: running",
        "Cost: $0.00",
        "Limit: $5.00",
      ];
      for (const [title, more] of [
        ["Approve merge", ["Approval: merge"]],
        ["Raise the cost limit", []],
        ["Cancel the run", []],
      ] as const) {
        yield* clickButton(view, title, ".actions");
        expect(yield* dialogFacts(view)).toEqual([...facts, ...more]);
        expect(yield* dialogText(view)).not.toContain("text of an agent");

        yield* clickButton(view, "Back", "dialog");
        yield* waitForNoDialog(view);
      }
    }),
  ));

test("an open confirmation follows the run and never lowers the limit", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const { run, view } = yield* openRunningRun(url);
      yield* clickButton(view, "Raise the cost limit", ".actions");
      yield* Effect.promise(async () => {
        await view.click("dialog input");
        await view.type("10");
      });

      yield* client.runs.setCostLimit({
        params: { id: run.id },
        payload: { costLimit: CostLimit.make(20) },
      });
      yield* dialogFacts(view).pipe(
        Effect.repeat({
          until: (facts) => facts.includes("Limit: $20.00"),
          schedule: Schedule.spaced("50 millis"),
        }),
        Effect.timeout("10 seconds"),
      );
      yield* clickButton(view, "Raise the cost limit", "dialog");
      yield* Effect.sleep("500 millis");

      expect(yield* dialogText(view)).not.toBeNull();
      const { costLimit } = yield* client.runs.get({ params: { id: run.id } });
      expect(Number(costLimit)).toBe(20);
    }),
  ));

test("the owner approves from the page after a confirmation", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { run, view } = yield* openRunningRun(url);
      yield* sql`INSERT INTO approvals (run_id, name) VALUES (${run.id}, ${HOSTILE})`;
      const isGiven = sql`SELECT 1 FROM approvals WHERE run_id = ${run.id} AND given_at IS NOT NULL`;
      const title = `Approve ${HOSTILE}`;
      yield* waitForText(view, title);

      yield* clickButton(view, title, ".actions");
      expect(yield* dialogText(view)).toContain(run.id);
      yield* expectNoHtml(view);
      yield* clickButton(view, "Back", "dialog");
      yield* waitForNoDialog(view);
      expect(yield* isGiven).toHaveLength(0);

      yield* clickButton(view, title, ".actions");
      yield* clickButton(view, title, "dialog");
      yield* waitForNoDialog(view);
      expect(yield* isGiven).toHaveLength(1);
    }),
  ));

test("the owner can only raise the cost limit", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const { run, view } = yield* openRunningRun(url);
      const typeLimit = (limit: string) =>
        Effect.promise(async () => {
          await view.click("dialog input");
          await view.type(limit);
          await view.press("Enter");
        });
      const limit = client.runs
        .get({ params: { id: run.id } })
        .pipe(Effect.map(({ costLimit }) => Number(costLimit)));

      yield* clickButton(view, "Raise the cost limit", ".actions");
      yield* typeLimit("5");
      yield* Effect.sleep("500 millis");
      expect(yield* dialogText(view)).not.toBeNull();
      expect(yield* limit).toBe(5);

      yield* typeLimit(".5");
      yield* waitForNoDialog(view);
      expect(yield* limit).toBe(5.5);
      yield* waitForText(view, "$5.50");
    }),
  ));

test("the owner cancels from the page, also after a lost connection", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const { view } = yield* openRunningRun(url);
      yield* clickButton(view, "Cancel the run", ".actions");

      yield* setOffline(view, true);
      yield* clickButton(view, "Cancel the run", "dialog");
      yield* waitForText(view, "You can safely try again");
      yield* setOffline(view, false);

      yield* clickButton(view, "Cancel the run", "dialog");
      yield* waitForNoDialog(view);
      yield* waitForText(view, "cancelling");
    }),
  ));

test("one click pauses a run, and one click resumes it", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { run, view } = yield* openRunningRun(url);

      yield* clickButton(view, "Pause", ".actions");
      yield* waitForText(view, "pausing");

      yield* sql`UPDATE runs SET status = 'suspended' WHERE id = ${run.id}`;
      yield* waitForText(view, "paused");

      yield* clickButton(view, "Resume", ".actions");
      yield* waitForText(view, "suspended");
    }),
  ));

test("the owner drains and stops a run after a confirmation", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { run, view } = yield* openRunningRun(url);

      yield* sql`UPDATE runs SET can_drain = true WHERE id = ${run.id}`;
      yield* waitForText(view, "Drain");
      yield* clickButton(view, "Drain", ".actions");
      yield* clickButton(view, "Drain", "dialog");
      yield* waitForNoDialog(view);
      yield* waitForText(view, "draining");

      yield* clickButton(view, "Stop now", ".actions");
      yield* clickButton(view, "Stop now", "dialog");
      yield* waitForNoDialog(view);
      yield* waitForText(view, "stopping");
    }),
  ));

test("an ended run refuses a change and has no buttons", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { run, view } = yield* openRunningRun(url);
      yield* clickButton(view, "Cancel the run", ".actions");
      yield* sql`UPDATE runs SET status = 'failed', failure = 'The end', ended_at = now() WHERE id = ${run.id}`;

      yield* clickButton(view, "Cancel the run", "dialog");
      yield* waitForText(view, "The run has ended");
      yield* clickButton(view, "Back", "dialog");
      yield* waitForText(view, "The end");
      expect(yield* countOf(view, ".actions")).toBe(0);
    }),
  ));

test("a failure and a log with HTML stay text", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { run, view } = yield* openRunningRun(url);
      yield* insertEvent(run.id, {
        _tag: "LogWritten",
        level: "ERROR",
        message: HOSTILE,
        annotations: { [HOSTILE]: HOSTILE },
      });
      yield* expectNoHtml(view);

      yield* sql`UPDATE runs SET status = 'failed', failure = ${`The end: ${HOSTILE}`}, ended_at = now() WHERE id = ${run.id}`;
      yield* waitForText(view, `The end: ${HOSTILE}`);
      yield* expectNoHtml(view);
    }),
  ));

test("a run that does not exist has a link to all runs", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      yield* submit("First");
      const view = yield* openBoard(url, `#/runs/${crypto.randomUUID()}`);
      yield* waitForText(view, "This run does not exist");

      yield* Effect.promise(() => view.click("main a"));
      yield* waitForElements(view, "main a", 0);
      expect(yield* evaluate<string>(view, "location.hash")).toBe("#/");
    }),
  ));

test("the board marks a trial", () =>
  withBoard((url) =>
    Effect.gen(function* () {
      const client = yield* connect(TOKEN);
      const { run } = yield* client.runs.try({
        payload: {
          requestId: RequestId.make(crypto.randomUUID()),
          code: testBundle("First"),
          input: { id: "1" },
          source: "test",
        },
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO approvals (run_id, name) VALUES (${run.id}, 'merge')`;
      yield* submit("Second");

      const view = yield* openBoard(url);
      yield* waitForText(view, "Second");
      const names = yield* evaluate<ReadonlyArray<string>>(
        view,
        "[...document.querySelectorAll('nav a.name')].map((name) => name.textContent)",
      );
      expect(names).toEqual(["Second", "First (trial)"]);

      yield* Effect.promise(() => view.click("nav li:last-child a.name"));
      yield* waitForText(view, "Approve merge");
      expect(
        yield* evaluate<string>(
          view,
          "document.querySelector('h1').textContent",
        ),
      ).toBe("First (trial)");

      yield* clickButton(view, "Approve merge", ".actions");
      expect(yield* dialogFacts(view)).toContain(
        "Workflow: tests/First (trial, not live)",
      );
    }),
  ));
