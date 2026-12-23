/** Keeps only the end of an output, because errors are usually there. */
export const makeOutputTail = (maxBytes: number) => {
  let bytes = Buffer.alloc(0);
  let omittedBytes = 0;

  return {
    add: (chunk: Uint8Array) => {
      const all = Buffer.concat([bytes, chunk]);
      const excess = Math.max(0, all.length - maxBytes);

      bytes = all.subarray(excess);
      omittedBytes += excess;
    },
    result: () => ({ output: bytes.toString("utf8"), omittedBytes }),
  };
};
