/** What the server answered, or why there is no answer. */
export type Answer<Body> =
  | { readonly _tag: "Success"; readonly body: Body }
  | { readonly _tag: "Refused" }
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Conflict" }
  | { readonly _tag: "NoConnection" };

interface Request {
  readonly path: string;
  /** Null only for the sign-in. */
  readonly token: string | null;
  readonly signal: AbortSignal;
}

async function request<Body>(
  { path, token, signal }: Request,
  options: {
    readonly init: RequestInit;
    readonly readBody: (response: Response) => Promise<Body>;
  },
): Promise<Answer<Body>> {
  try {
    const response = await fetch(path, {
      ...options.init,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        "content-type": "application/json",
      },
      signal,
    });
    if (response.status === 401) return { _tag: "Refused" };
    if (response.status === 404) return { _tag: "NotFound" };
    if (response.status === 409) return { _tag: "Conflict" };
    if (!response.ok) return { _tag: "NoConnection" };

    return { _tag: "Success", body: await options.readBody(response) };
  } catch {
    return { _tag: "NoConnection" };
  }
}

/** `Body` is not checked, because the server that sent this page also sends the answer. */
export const get = <Body>(options: Request) =>
  request(options, {
    init: {},
    readBody: async (response) => (await response.json()) as Body,
  });

export const post = (options: Request, payload: unknown) =>
  request<void>(options, {
    init: { method: "POST", body: JSON.stringify(payload) },
    readBody: async () => {},
  });

/** Exchanges the code of a link from `segno board` for the token. */
export const signIn = (code: string, signal: AbortSignal) =>
  request(
    { path: "/board/sign-in", token: null, signal },
    {
      init: { method: "POST", body: JSON.stringify({ code }) },
      readBody: async (response) =>
        (await response.json()) as { readonly token: string },
    },
  );
