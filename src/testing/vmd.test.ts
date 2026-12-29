import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImageId } from "../vm/vmd.ts";
import { checkVmdContract } from "./vmd-contract.ts";
import { startFakeVmd } from "./vmd.ts";

test("the fake service answers like the real one", async () => {
  const directory = mkdtempSync(join(tmpdir(), "vmd-"));
  const image = ImageId.make(`sha256:${"a".repeat(64)}`);
  const vmd = startFakeVmd({ directory, images: { app: image } });

  try {
    await checkVmdContract({
      socket: vmd.socket,
      name: "app",
      image,
      otherImage: `sha256:${"b".repeat(64)}`,
    });

    expect(vmd.requests.length).toBeGreaterThan(0);
  } finally {
    vmd.close();
    rmSync(directory, { recursive: true });
  }
});
