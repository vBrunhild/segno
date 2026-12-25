import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkVmdContract } from "./vmd-contract.ts";
import { startFakeVmd } from "./vmd.ts";

test("the fake service answers like the real one", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vmd-"));
  const vmd = startFakeVmd({ directory });

  try {
    await checkVmdContract({
      socket: vmd.socket,
      image: `sha256:${"a".repeat(64)}`,
      otherImage: `sha256:${"b".repeat(64)}`,
    });

    expect(vmd.requests.length).toBeGreaterThan(0);
  } finally {
    vmd.close();
    rmSync(directory, { recursive: true });
  }
});
