/** What the server answered, or why there is no answer. */
export type Answer<Body> =
  | { readonly _tag: "Success"; readonly body: Body }
  | { readonly _tag: "Refused" }
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "NoConnection" };

/** `Body` is not checked, because the server that sent this page also sends the answer. */
export async function get<Body>(options: {
  readonly path: string;
  readonly token: string;
  readonly signal: AbortSignal;
}): Promise<Answer<Body>> {
  const { path, token, signal } = options;

  try {
    const response = await fetch(path, {
      headers: { authorization: `Bearer ${token}` },
      signal,
    });
    if (response.status === 401) return { _tag: "Refused" };
    if (response.status === 404) return { _tag: "NotFound" };
    if (!response.ok) return { _tag: "NoConnection" };

    return { _tag: "Success", body: (await response.json()) as Body };
  } catch {
    return { _tag: "NoConnection" };
  }
}
