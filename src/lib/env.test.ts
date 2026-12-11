import { afterEach, describe, expect, test } from "bun:test";
import { envOr } from "./env";

const NAME = "TFM_ENV_OR_PROBE";
const saved = process.env[NAME];
afterEach(() => {
  if (saved === undefined) delete process.env[NAME];
  else process.env[NAME] = saved;
});

describe("envOr", () => {
  test("returns the value when set", () => {
    process.env[NAME] = "/somewhere";
    expect(envOr(NAME, "/fallback")).toBe("/somewhere");
  });

  test("returns the fallback when unset", () => {
    delete process.env[NAME];
    expect(envOr(NAME, "/fallback")).toBe("/fallback");
  });

  test("returns the fallback when empty (XDG: empty means unset)", () => {
    process.env[NAME] = "";
    expect(envOr(NAME, "/fallback")).toBe("/fallback");
  });
});
