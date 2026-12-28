/** The page in the browser. It uses no code from Effect and only types from `src/api.ts`. */
import { element, setText } from "./dom.ts";
import { type Answer, get, post, signIn } from "./requests.ts";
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

function showSignedOut(problem: string) {
  setText(notice, problem);
  main.replaceChildren(element("p", "Run `segno board` to sign in"));
}

async function signInWith(code: string, signal: AbortSignal) {
  const answer = await signIn(code, signal);
  if (signal.aborted) return;

  if (answer._tag !== "Success") {
    showSignedOut(
      answer._tag === "Refused"
        ? "This link was already used or is too old"
        : "No connection to the server",
    );
    return;
  }

  localStorage.setItem(TOKEN_KEY, answer.body.token);
  openPage();
}

function openPage() {
  current.abort();
  current = new AbortController();
  const { signal } = current;

  const code = /^#code=(.+)$/.exec(location.hash)?.[1];
  if (code !== undefined) {
    history.replaceState(null, "", "#/");
    void signInWith(code, signal);
    return;
  }

  const token = localStorage.getItem(TOKEN_KEY);
  if (token === null) {
    showSignedOut("");
    return;
  }

  const showProblem = <Body>(answer: Answer<Body>) => {
    if (signal.aborted) return answer;

    if (answer._tag === "Refused") {
      current.abort();
      localStorage.removeItem(TOKEN_KEY);
      showSignedOut("The server refused the token");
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
