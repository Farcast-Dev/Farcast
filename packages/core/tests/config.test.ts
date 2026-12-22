import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, readOptionalComputeConfig, saveConfig } from "../src/config.ts";

test("compute.provider round-trips both providers and rejects unknown names", () => {
  const farcastHome = fs.mkdtempSync(path.join(os.tmpdir(), "farcast-provider-config-"));
  try {
    for (const provider of ["sail", "modal"] as const) {
      saveConfig(loadConfig({ farcastHome, compute: { provider } }, {}));
      expect(loadConfig({ farcastHome }, {}).compute).toEqual({ provider });
    }
    expect(readOptionalComputeConfig({ provider: "other" })?.invalidReason).toContain("compute.provider");
  } finally {
    fs.rmSync(farcastHome, { recursive: true, force: true });
  }
});
