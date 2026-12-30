import { onSettled } from "solid-js";
import type { Answer } from "./requests.ts";

export interface Connection {
  readonly ask: <Body>(path: string) => Promise<Answer<Body>>;
  readonly send: (path: string, payload: unknown) => Promise<Answer<void>>;
}

/** Repeats the work until it returns "stop" or the page removes the component. */
export function repeat(options: {
  readonly every: number;
  readonly work: (isRemoved: () => boolean) => Promise<"continue" | "stop">;
}) {
  const { every, work } = options;

  onSettled(() => {
    let isRemoved = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const next = async () => {
      const result = await work(() => isRemoved);
      if (!isRemoved && result === "continue") timer = setTimeout(next, every);
    };
    void next();

    return () => {
      isRemoved = true;
      clearTimeout(timer);
    };
  });
}
