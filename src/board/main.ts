/** The page in the browser. It uses no code from Effect and only types from `src/api.ts`. */
import { element, setText } from "./dom.ts";
import { type Answer, get, post } from "./requests.ts";
import { showRunList } from "./run-list.ts";
import { showRunPage } from "./run-page.ts";

export interface PageContext {
  readonly main: HTMLElement;

  /** Shows a lost connection and a refused token to the owner. */
  readonly ask: <Body>(path: string) => Promise<Answer<Body>>;
  readonly send: (path: string, payload: unknown) => Promise<Answer<void>>;
  readonly wait: (milliseconds: number) => Promise<void>;

  /** Aborted when the owner opens another page. */
  readonly signal: AbortSignal;
}

/** Updates its content until the signal is aborted. */
export type Page = (context: PageContext) => Promise<void>;

const TOKEN_KEY = "segno-token";

const main = document.querySelector("main")!;
const notice = document.querySelector("#notice")!;

let current = new AbortController();

function pageFor(hash: string): Page {
  const runId = /^#\/runs\/([\da-f-]{36})$/i.exec(hash)?.[1];

  return runId === undefined ? showRunList : showRunPage(runId);
}

function showTokenForm(problem: string) {
  const input = element("input");
  input.type = "password";
  input.required = true;
  input.autocomplete = "off";
  // A header cannot contain other characters.
  input.pattern = "[!-~]+";

  const form = element(
    "form",
    element("label", "Token of the server", input),
    element("button", "Open"),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    localStorage.setItem(TOKEN_KEY, input.value);
    openPage();
  });

  setText(notice, problem);
  main.replaceChildren(form);
  input.focus();
}

function openPage() {
  current.abort();
  current = new AbortController();
  const { signal } = current;

  const token = localStorage.getItem(TOKEN_KEY);
  if (token === null) {
    showTokenForm("");
    return;
  }

  const showProblem = <Body>(answer: Answer<Body>) => {
    if (signal.aborted) return answer;

    if (answer._tag === "Refused") {
      current.abort();
      localStorage.removeItem(TOKEN_KEY);
      showTokenForm("The server refused the token");
      return answer;
    }

    setText(
      notice,
      answer._tag === "NoConnection" ? "No connection to the server" : "",
    );
    return answer;
  };

  const ask = async <Body>(path: string) =>
    showProblem(await get<Body>({ path, token, signal }));

  const send = async (path: string, payload: unknown) =>
    showProblem(await post({ path, token, signal }, payload));

  const wait = (milliseconds: number) =>
    new Promise<void>((resolve) => {
      const stop = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", stop);
        resolve();
      }, milliseconds);
      signal.addEventListener("abort", stop);
    });

  setText(notice, "");
  void pageFor(location.hash)({ main, ask, send, wait, signal });
}

addEventListener("hashchange", openPage);
openPage();
