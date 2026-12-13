import { describe, expect, test } from "bun:test";
import { RGBA, TextAttributes } from "@opentui/core";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { THEME_PRESETS } from "../config/themes-presets";
import { ansiToStyledText, batArgs, batThemeFor, findBat, resolveBat, runBat } from "./bat";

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

describe("ansiToStyledText edges", () => {
  test("truncated CSI at EOF is dropped, prior text preserved", () => {
    expect(plain("ok \x1b[31")).toBe("ok ");
    expect(plain("\x1b[38;5;111mconst\x1b[0m")).toBe("const");
  });

  test("OSC terminated by ST (ESC backslash) is consumed", () => {
    const s = "a\x1b]8;;http://example.com\x1b\\link\x1b]8;;\x1b\\b";
    expect(plain(s)).toBe("alinkb");
  });

  test("basic SGR fg (31) maps via RGBA.fromIndex; 39 clears it", () => {
    const chunks = ansiToStyledText("\x1b[31mred\x1b[39mplain").chunks;
    expect(chunks[0]?.text).toBe("red");
    expect(chunks[0]?.fg).toEqual(RGBA.fromIndex(1));
    expect(chunks[1]?.text).toBe("plain");
    expect(chunks[1]?.fg).toBeUndefined();
  });

  test("invalid extended-color forms leak no fresh codes (round-4 L1)", () => {
    // 58;1 / 38;0: mode invalid — rest of sequence dropped, no bold/reset
    expect(ansiToStyledText("\x1b[58;1mX").chunks[0]?.attributes).toBeUndefined();
    const b = ansiToStyledText("\x1b[31mA\x1b[38;0mB").chunks;
    expect(b[1]?.fg).toEqual(RGBA.fromIndex(1));
    // ITU spelling is NOT guessed (round-5 L1): bat emits only the RGB
    // form, so 38;2;00;10;20;30 reads RGB(0,10,20) then leftover 30 runs
    // as basic fg — fg ends at index 0, never RGB(10,20,30)
    expect(ansiToStyledText("\x1b[38;2;00;10;20;30mX").chunks[0]?.fg).toEqual(RGBA.fromIndex(0));
    // colon mode compares numerically too: "05" is mode 5
    expect(ansiToStyledText("\x1b[38:05:111mX").chunks[0]?.fg).toEqual(RGBA.fromIndex(111));
  });

  test("out-of-range 256-color index is skipped, never throws", () => {
    // RGBA.fromIndex(999) throws RangeError; the parser must validate
    // instead of blanking the preview (round-2 review M1)
    const chunks = ansiToStyledText("\x1b[38;5;999mX\x1b[48;5;300mY").chunks;
    expect(chunks.map((c) => c.text).join("")).toBe("XY");
    expect(chunks[0]?.fg).toBeUndefined();
    expect(chunks[0]?.bg).toBeUndefined();
  });

  test("out-of-range truecolor operands are skipped, never thrown on", () => {
    const chunks = ansiToStyledText("\x1b[38;2;999;0;0mX").chunks;
    expect(chunks[0]?.text).toBe("X");
    expect(chunks[0]?.fg).toBeUndefined();
  });

  test("empty SGR param means 0 (ESC[1;;31m = bold, reset, red)", () => {
    const chunks = ansiToStyledText("\x1b[1;;31mX").chunks;
    expect(chunks[0]?.text).toBe("X");
    expect(chunks[0]?.fg).toEqual(RGBA.fromIndex(1));
    expect(chunks[0]?.attributes).toBeUndefined();
  });

  test("incomplete extended color consumes its operands (no DIM/reset leak)", () => {
    const chunks = ansiToStyledText("\x1b[1mA\x1b[38;2;255;0mB").chunks;
    const joined = chunks.map((c) => c.text).join("");
    expect(joined).toBe("AB");
    const b = chunks.find((c) => c.text.includes("B"));
    expect(b?.attributes).toBe(TextAttributes.BOLD);
    expect(b?.fg).toBeUndefined();
  });

  test("colon sub-parameter colors (38:5:n and 38:2::r:g:b)", () => {
    const chunks = ansiToStyledText("\x1b[38:5:111mA\x1b[38:2::10:20:30mB").chunks;
    expect(chunks[0]?.text).toBe("A");
    expect(chunks[0]?.fg).toEqual(RGBA.fromIndex(111));
    expect(chunks[1]?.text).toBe("B");
    expect(chunks[1]?.fg).toEqual(RGBA.fromInts(10, 20, 30));
  });

  test("non-m CSI ending in an ECMA final byte is consumed exactly", () => {
    // backtick is 0x60, inside the 0x40-0x7e final range but outside [A-Za-z@~]
    const chunks = ansiToStyledText("\x1b[1`BOLD").chunks;
    expect(chunks.map((c) => c.text).join("")).toBe("BOLD");
    expect(chunks[0]?.attributes).toBeUndefined();
  });

  test("underline color 58 operands are consumed, never re-read as codes", () => {
    const a = ansiToStyledText("\x1b[58;5;1mX").chunks;
    expect(a[0]?.text).toBe("X");
    expect(a[0]?.attributes).toBeUndefined();
    expect(a[0]?.fg).toBeUndefined();
    const b = ansiToStyledText("\x1b[58;2;10;20;30mY").chunks;
    expect(b[0]?.text).toBe("Y");
    expect(b[0]?.attributes).toBeUndefined();
    expect(b[0]?.bg).toBeUndefined();
  });

  test("truecolor without colorspace (colon 5-part, semicolon RGB + trailing codes)", () => {
    const a = ansiToStyledText("\x1b[38:2:10:20:30mX").chunks;
    expect(a[0]?.fg).toEqual(RGBA.fromInts(10, 20, 30));
    // bat dialect: RGB consumes exactly 4 operands, trailing codes run —
    // the ITU colorspace spelling is not guessed (round-5 L1)
    const b = ansiToStyledText("\x1b[38;2;10;20;30;1mY").chunks;
    expect(b[0]?.fg).toEqual(RGBA.fromInts(10, 20, 30));
    expect(b[0]?.attributes).toBe(TextAttributes.BOLD);
  });

  test("empty extended-color operand is invalid, not index 0", () => {
    const chunks = ansiToStyledText("\x1b[38;5;mX").chunks;
    expect(chunks[0]?.text).toBe("X");
    expect(chunks[0]?.fg).toBeUndefined();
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
    expect(batArgs("a.ts", 40, "none", "Dracula")).toContain("--theme=Dracula");
    expect(batArgs("a.ts", 40, "none", "Aura").some((a) => a.startsWith("--theme"))).toBe(false);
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

describe("ansiToStyledText", () => {
  test("plain text passes through as one unstyled chunk", () => {
    const st = ansiToStyledText("hello\nworld");
    expect(st.chunks).toHaveLength(1);
    expect(st.chunks[0]?.text).toBe("hello\nworld");
    expect(st.chunks[0]?.fg).toBeUndefined();
  });

  test("256-color fg applies and reset clears it", () => {
    const st = ansiToStyledText("\x1b[38;5;111mconst\x1b[0m plain");
    expect(plain("\x1b[38;5;111mconst\x1b[0m plain")).toBe("const plain");
    expect(st.chunks[0]?.text).toBe("const");
    expect(st.chunks[0]?.fg).toEqual(RGBA.fromIndex(111));
    expect(st.chunks[1]?.text).toBe(" plain");
    expect(st.chunks[1]?.fg).toBeUndefined();
  });

  test("truecolor bg and bold attribute", () => {
    const st = ansiToStyledText("\x1b[1;48;2;10;20;30mx\x1b[0m");
    expect(st.chunks[0]?.attributes).toBe(TextAttributes.BOLD);
    expect(st.chunks[0]?.bg).toEqual(RGBA.fromInts(10, 20, 30));
  });

  test("OSC sequences are consumed, text survives", () => {
    expect(plain("\x1b]8;;https://example.com\x07link\x1b]8;;\x07")).toBe("link");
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
