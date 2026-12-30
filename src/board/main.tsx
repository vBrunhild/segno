/** The page in the browser. It uses no code from Effect and only types from `src/api.ts`. */
import { createSignal } from "solid-js";
import { render, setTrustedTypesPolicy } from "@solidjs/web";
import { type Access, App } from "./app.tsx";
import { signIn } from "./requests.ts";

// TypeScript has no types for this part of the browser.
declare const trustedTypes: {
  readonly createPolicy: <Policy>(name: string, policy: Policy) => Policy;
};

const TOKEN_KEY = "segno-token";

function savedAccess(): Access {
  const token = localStorage.getItem(TOKEN_KEY);

  return token === null
    ? { _tag: "SignedOut", problem: "" }
    : { _tag: "SignedIn", token };
}

const [access, setAccess] = createSignal<Access>(savedAccess());
const [hash, setHash] = createSignal(location.hash);

async function signInWith(code: string) {
  const answer = await signIn(code);

  if (answer._tag !== "Success") {
    setAccess({
      _tag: "SignedOut",
      problem:
        answer._tag === "Refused"
          ? "This link was already used or is too old"
          : "No connection to the server",
    });
    return;
  }

  localStorage.setItem(TOKEN_KEY, answer.body.token);
  setAccess(savedAccess());
}

function followHash() {
  const code = /^#code=(.+)$/.exec(location.hash)?.[1];
  if (code !== undefined) {
    history.replaceState(null, "", "#/");
    void signInWith(code);
  }

  setHash(location.hash);
}

function signOut() {
  localStorage.removeItem(TOKEN_KEY);
  setAccess({ _tag: "SignedOut", problem: "The server refused the token" });
}

// The compiler of Solid writes the templates. Text from the API never becomes one.
setTrustedTypesPolicy(
  trustedTypes.createPolicy("solid", {
    createHTML: (template: string) => template,
  }),
);
addEventListener("hashchange", followHash);
followHash();
render(
  () => <App access={access()} hash={hash()} onRefused={signOut} />,
  document.body,
);
