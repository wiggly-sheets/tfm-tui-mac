import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { THEME_PRESETS } from "../config/themes-presets";
import { ansiToStyledText } from "../ui/bat-ansi";
import { batArgs, batThemeFor, findBat, resolveBat, runBat } from "./bat";

const plain = (ansi: string): string =>
  ansiToStyledText(ansi)
    .chunks.map((c) => c.text)
    .join("");

describe("mapped preset set (always runs, bat-independent)", () => {
  test("derived mapped presets equal the pinned set", () => {
    // derived, not hardcoded: a newly mapped preset is covered automatically
    const presets = THEME_PRESETS.map((p) => p.name).filter((n) => batThemeFor(n) !== null);
    // pin the derived SET exactly (round-5 N2): a new mapping or preset
    // rename must be a deliberate edit here, not a silent ride-along.
    // Unconditional (round-6 L1): gating this on a system bat let a preset
    // rename silently unmap on bat-less machines.
    expect([...presets].sort()).toEqual(
      [
        "Catppuccin",
        "Dracula",
        "Frappe",
        "Gruvbox",
        "Macchiato",
        "Monokai",
        "Nord",
        "One Dark",
        "Solarized",
        "Tokyo Night",
        "Zenburn",
      ].sort(),
    );
  });
});

describe("mapped theme names exist in the system bat (when present)", () => {
  test.skipIf(!findBat())("every mapped --theme is known to bat", async () => {
    const presets = THEME_PRESETS.map((p) => p.name).filter((n) => batThemeFor(n) !== null);
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-bat-theme-"));
    const file = path.join(dir, "sample.ts");
    writeFileSync(file, "const x = 1;\n");
    for (const preset of presets) {
      const theme = batThemeFor(preset);
      expect(theme).not.toBeNull();
      const proc = Bun.spawn([findBat()!, `--theme=${theme}`, "--color=never", "--paging=never", file], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
      const [errText, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(errText).not.toContain("Unknown theme");
      expect(code).toBe(0);
    }
  });
});

describe("resolveBat", () => {
  test("prefers bat over batcat", () => {
    expect(resolveBat((n) => (n === "bat" ? "/usr/bin/bat" : "/usr/bin/batcat"), "")).toBe("/usr/bin/bat");
  });

  test("falls back to batcat (Debian name)", () => {
    expect(resolveBat((n) => (n === "batcat" ? "/usr/bin/batcat" : null), "")).toBe("/usr/bin/batcat");
  });

  test("null when neither exists", () => {
    expect(resolveBat(() => null, "")).toBeNull();
  });

  test("$TFM_BAT PATH name wins over bat/batcat", () => {
    const which = (n: string) => `/usr/bin/${n}`;
    expect(resolveBat(which, "mybat")).toBe("/usr/bin/mybat");
  });

  test("$TFM_BAT absolute runnable path wins; unresolvable pin falls through", () => {
    const which = (n: string) => (n === "bat" ? "/usr/bin/bat" : null);
    expect(resolveBat(which, process.execPath)).toBe(process.execPath);
    expect(resolveBat(which, "/nonexistent/bat")).toBe("/usr/bin/bat");
    expect(resolveBat(which, "no-such-bat-name")).toBe("/usr/bin/bat");
  });
});

describe("batThemeFor", () => {
  test("GitHub unmapped (bat GitHub theme is light, tfm GitHub is dark)", () => {
    expect(batThemeFor("GitHub")).toBeNull();
  });

  test("prototype names do not leak through the lookup", () => {
    expect(batThemeFor("toString")).toBeNull();
    expect(batThemeFor("constructor")).toBeNull();
  });

  test("exact-equivalent presets map to bundled bat themes", () => {
    expect(batThemeFor("Dracula")).toBe("Dracula");
    expect(batThemeFor("Tokyo Night")).toBe("tokyonight_night");
    expect(batThemeFor("Catppuccin")).toBe("Catppuccin Mocha");
    // full-map pin (round-4 L4): existence in bat alone would pass with
    // Frappe/Macchiato swapped — every target is pinned exactly
    expect(batThemeFor("Frappe")).toBe("Catppuccin Frappe");
    expect(batThemeFor("Macchiato")).toBe("Catppuccin Macchiato");
    expect(batThemeFor("Gruvbox")).toBe("gruvbox-dark");
    expect(batThemeFor("Monokai")).toBe("Monokai Extended");
    expect(batThemeFor("Nord")).toBe("Nord");
    expect(batThemeFor("One Dark")).toBe("OneHalfDark");
    expect(batThemeFor("Solarized")).toBe("Solarized (dark)");
    expect(batThemeFor("Zenburn")).toBe("zenburn");
  });

  test("unmapped/custom/null -> no --theme (bat keeps its own)", () => {
    expect(batThemeFor("Aura")).toBeNull();
    expect(batThemeFor(null)).toBeNull();
    expect(batThemeFor(undefined)).toBeNull();
  });

  test("batArgs carries --theme only when mapped", () => {
    // batArgs takes the already-mapped bat theme; mapping is batThemeFor's job
    expect(batArgs("a.ts", 40, "none", batThemeFor("Dracula"))).toContain("--theme=Dracula");
    expect(batArgs("a.ts", 40, "none", batThemeFor("Aura")).some((a) => a.startsWith("--theme"))).toBe(false);
    expect(batArgs("a.ts", 40, "none").some((a) => a.startsWith("--theme"))).toBe(false);
  });
});

describe("batArgs", () => {
  test("pins paging/color/style/width and guards the path with --", () => {
    const args = batArgs("/tmp/-dash.ts", 42.7, "char");
    expect(args).toContain("--color=always");
    // piped stdout turns decorations (line numbers) off in bat unless forced
    expect(args).toContain("--decorations=always");
    // user bat config (language/syntax maps/tabs) must not leak in
    expect(args).toContain("--no-config");
    // BAT_TABS env must not shift wrap accounting in the pane
    expect(args).toContain("--tabs=4");
    expect(args).toContain("--paging=never");
    expect(args).toContain("--style=numbers");
    expect(args).toContain("--terminal-width=42");
    expect(args).toContain("--wrap=character");
    expect(args.slice(-2)).toEqual(["--", "/tmp/-dash.ts"]);
  });

  test("wrap modes map and width floors at 8", () => {
    expect(batArgs("a", 3, "none")).toContain("--wrap=never");
    expect(batArgs("a", 3, "word")).toContain("--wrap=word");
    expect(batArgs("a", 3, "none")).toContain("--terminal-width=8");
  });
});

describe("runBat", () => {
  test("no binary -> null (caller falls back)", async () => {
    expect(await runBat("anything", 40, "none", null)).toBeNull();
  });

  test.skipIf(!findBat())("real bat highlights a temp file", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-bat-"));
    const file = path.join(dir, "x.ts");
    writeFileSync(file, "const answer = 42;\n");
    const out = await runBat(file, 40, "none");
    expect(out).not.toBeNull();
    expect(out!).toContain("\x1b[");
    expect(plain(out!)).toContain("const answer = 42;");
    expect(plain(out!)).toMatch(/1\s+const answer = 42;/);
  });

  test.skipIf(!findBat())("missing file -> null, not a throw", async () => {
    expect(await runBat("/nonexistent/definitely-not-here.ts", 40, "none")).toBeNull();
  });
});

// spawn-layer behavior against a fake executable: a reviewer round found
// runBatOnce + dedupe had zero coverage on bat-less systems, so exercise
// exit codes, the byte cap, dedupe, and the timeout directly
const describeUnix = process.platform === "win32" ? describe.skip : describe;
const mkFakeBat = (body: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-fakebat-"));
  const bin = path.join(dir, "fake-bat");
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
};

describeUnix("runBat with a fake binary", () => {
  test("nonzero exit (even with output) -> null", async () => {
    expect(await runBat("x.ts", 40, "none", mkFakeBat("echo partial; exit 3"))).toBeNull();
  });

  test("empty stdout, exit 0 -> null", async () => {
    expect(await runBat("x.ts", 40, "none", mkFakeBat("exit 0"))).toBeNull();
  });

  test("output past the byte cap -> null, not a hang", async () => {
    const bin = mkFakeBat("head -c 9000000 /dev/zero | tr '\\0' 'a'");
    expect(await runBat("x.ts", 40, "none", bin)).toBeNull();
  });

  test("concurrent identical calls share one spawn", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-fakebat-count-"));
    const counter = path.join(dir, "count");
    const bin = mkFakeBat(`echo x >> ${counter}; sleep 0.3; echo out`);
    const [a, b] = await Promise.all([runBat("x.ts", 40, "none", bin), runBat("x.ts", 40, "none", bin)]);
    expect(a).toBe("out\n");
    expect(b).toBe(a);
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("a binary that never exits is bounded by the spawn timeout", async () => {
    const started = Date.now();
    expect(await runBat("x.ts", 40, "none", mkFakeBat("exec sleep 30"))).toBeNull();
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);
});
