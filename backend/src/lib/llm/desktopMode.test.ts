import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it.each(["pi", "ai-sdk"])(
  "loads only the selected desktop layer through both normal entry points (%s)",
  async (layer) => {
    const { stderr } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", path.join(__dirname, "__tests__/fixtures/desktopModuleLoad.cjs")],
      { env: { ...process.env, MIKE_DESKTOP_BACKEND: "1", MIKE_DESKTOP_MODEL_LAYER: layer } },
    );
    expect(stderr).not.toMatch(/AssertionError/);
  },
  30_000,
);
