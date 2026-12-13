import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isCutKeyFor,
  parseCopiedFiles,
  parsePlainPaths,
  publishPathsToSystemClipboard,
  sysClipTool,
} from "./clipboard";

const oldWayland = process.env.WAYLAND_DISPLAY;
const oldDisplay = process.env.DISPLAY;
afterEach(() => {
  if (oldWayland === undefined) delete process.env.WAYLAND_DISPLAY;
  else process.env.WAYLAND_DISPLAY = oldWayland;
  if (oldDisplay === undefined) delete process.env.DISPLAY;
  else process.env.DISPLAY = oldDisplay;
});

describe("parseCopiedFiles", () => {
  test("parses the gnome-copied-files format with percent-decoding", () => {
    const res = parseCopiedFiles("copy\nfile:///home/me/a%20b.txt\nfile:///home/me/c.txt");
    expect(res).toEqual({ op: "copy", paths: ["/home/me/a b.txt", "/home/me/c.txt"] });
  });

  test("cut maps to move", () => {
    const res = parseCopiedFiles("cut\nfile:///tmp/x");
    expect(res!.op).toBe("move");
  });

  test("header line is optional", () => {
    const res = parseCopiedFiles("file:///tmp/x");
    expect(res).toEqual({ op: "copy", paths: ["/tmp/x"] });
  });

  test("handles CRLF line endings", () => {
    const res = parseCopiedFiles("copy\r\nfile:///tmp/x\r\nfile:///tmp/y\r\n");
    expect(res!.paths).toEqual(["/tmp/x", "/tmp/y"]);
  });

  test("bare paths are not URIs (the read path falls back to parsePlainPaths)", () => {
    expect(parseCopiedFiles("/tmp/plain\n/tmp/paths")).toBeNull();
  });

  test("empty or blank payloads yield null", () => {
    expect(parseCopiedFiles("")).toBeNull();
    expect(parseCopiedFiles("\n\n")).toBeNull();
    expect(parseCopiedFiles("copy\nno-uris-here")).toBeNull();
  });

  test("malformed percent-encoding falls back to the raw string", () => {
    const res = parseCopiedFiles("copy\nfile:///tmp/%zz.txt");
    expect(res!.paths).toEqual(["/tmp/%zz.txt"]);
  });

  test("gnome payloads from other file managers round-trip through the parser", () => {
    const res = parseCopiedFiles("copy\nfile:///home/me/a%20b.txt");
    expect(res).toEqual({ op: "copy", paths: ["/home/me/a b.txt"] });
  });
});

describe("parsePlainPaths", () => {
  const exists = (p: string) => p === "/tmp/a" || p === "/tmp/b";

  test("accepts only absolute paths that exist (tfm's own text publish)", () => {
    expect(parsePlainPaths("/tmp/a\nrelative/miss\n/tmp/gone\n/tmp/b", exists)).toEqual({
      op: "copy",
      paths: ["/tmp/a", "/tmp/b"],
    });
  });

  test("random copied prose pastes nothing, never a file op", () => {
    expect(parsePlainPaths("hello world\nnot a path", exists)).toBeNull();
  });

  test("blank input yields null", () => {
    expect(parsePlainPaths("", exists)).toBeNull();
    expect(parsePlainPaths("\n\n", exists)).toBeNull();
  });

  test("default exists keeps a dangling symlink (lstat occupancy, not stat)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-clip-"));
    try {
      const real = path.join(dir, "real.txt");
      writeFileSync(real, "x");
      const dangling = path.join(dir, "dangling.txt");
      symlinkSync(path.join(dir, "no-such-target"), dangling);
      const gone = path.join(dir, "gone.txt");
      expect(parsePlainPaths(`${dangling}\n${real}\n${gone}`)).toEqual({ op: "copy", paths: [dangling, real] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("publishPathsToSystemClipboard", () => {
  // the external-paste contract: whatever wl-copy/xclip receives must be
  // readable by a text/plain client. wl-copy offers ONE mime type — passing
  // `-t x-special/gnome-copied-files` makes terminals/editors paste NOTHING.
  test("sends bare paths with no -t (wl-copy infers text/plain)", () => {
    process.env.WAYLAND_DISPLAY = "wayland-0";
    let argv: string[] = [];
    let payload = "";
    const fakeSpawn = ((_cmd: string, args: string[]) => {
      argv = args;
      return {
        stdin: { end: (s: string) => (payload = s) },
        unref: () => {},
      };
    }) as unknown as Parameters<typeof publishPathsToSystemClipboard>[3];
    publishPathsToSystemClipboard(
      "copy",
      [{ path: "/home/me/a b.txt" }, { path: "/tmp/x" }],
      () => {},
      fakeSpawn,
      "linux",
    );
    expect(argv).toEqual([]); // no -t: wl-copy advertises text/plain + UTF8_STRING
    expect(payload).toBe("/home/me/a b.txt\n/tmp/x");
  });

  test("xclip path: bare paths, no gnome mime arg", () => {
    delete process.env.WAYLAND_DISPLAY;
    process.env.DISPLAY = ":0";
    let argv: string[] = [];
    let payload = "";
    const fakeSpawn = ((_cmd: string, args: string[]) => {
      argv = args;
      return {
        stdin: { end: (s: string) => (payload = s) },
        unref: () => {},
      };
    }) as unknown as Parameters<typeof publishPathsToSystemClipboard>[3];
    publishPathsToSystemClipboard("cut", [{ path: "/tmp/x" }], () => {}, fakeSpawn, "linux");
    expect(argv).toEqual(["-selection", "clipboard", "-l", "10"]);
    expect(payload).toBe("/tmp/x");
  });
});

describe("sysClipTool", () => {
  test("Wayland wins when both displays are set", () => {
    process.env.WAYLAND_DISPLAY = "wayland-0";
    process.env.DISPLAY = ":0";
    const t = sysClipTool("linux");
    expect(t!.put).toBe("wl-copy");
    expect(t!.getArgs).toEqual(["-t", "x-special/gnome-copied-files"]);
    expect(t!.getTextArgs).toEqual([]);
  });

  test("X11 xclip serves enough requests then exits (probes + fetch, no mid-paste expiry)", () => {
    delete process.env.WAYLAND_DISPLAY;
    process.env.DISPLAY = ":0";
    const t = sysClipTool("linux");
    expect(t!.put).toBe("xclip");
    expect(t!.putBase).toEqual(["-selection", "clipboard", "-l", "10"]);
    expect(t!.getTextArgs).toEqual(["-selection", "clipboard", "-o"]);
  });

  test("no display at all → null", () => {
    delete process.env.WAYLAND_DISPLAY;
    delete process.env.DISPLAY;
    expect(sysClipTool("linux")).toBeNull();
  });
});

describe("isCutKeyFor", () => {
  const clip = (mode: "copy" | "cut", paths: string[]) => ({ mode, items: paths.map((p) => ({ path: p })) });

  test("null/undefined clipboard cuts nothing", () => {
    expect(isCutKeyFor(null, "/a")).toBe(false);
    expect(isCutKeyFor(undefined, "/a")).toBe(false);
  });

  test("copy mode never dims", () => {
    expect(isCutKeyFor(clip("copy", ["/a"]), "/a")).toBe(false);
  });

  test("cut mode dims exactly the queued paths", () => {
    const c = clip("cut", ["/a", "/b"]);
    expect(isCutKeyFor(c, "/a")).toBe(true);
    expect(isCutKeyFor(c, "/b")).toBe(true);
    expect(isCutKeyFor(c, "/c")).toBe(false);
  });

  test("empty cut items match nothing", () => {
    expect(isCutKeyFor(clip("cut", []), "/a")).toBe(false);
  });
});

describe("darwin clipboard", () => {
  test("sysClipTool is pbcopy/pbpaste with no gnome type", async () => {
    const { sysClipTool: tool, readDarwinClipboard } = await import("./clipboard");
    expect(tool("darwin")).toEqual({ get: "pbpaste", put: "pbcopy", putBase: [], getArgs: [], getTextArgs: [] });
    expect(tool("linux") === null || tool("linux")?.put !== "pbcopy").toBe(true);
    void readDarwinClipboard;
  });

  test("Finder furl clipboard resolves POSIX paths, realpathed", async () => {
    const { readDarwinClipboard } = await import("./clipboard");
    const run = async (bin: string, args: string[]): Promise<string | null> => {
      if (bin === "/usr/bin/osascript" && args[1] === "clipboard info") return "«class furl», 30";
      if (bin === "/usr/bin/osascript") return "/tmp\n";
      return null;
    };
    // /tmp exists everywhere incl. CI; the bare dir resolves through realpath
    const got = await readDarwinClipboard(() => {}, run);
    expect(got?.paths).toEqual([await import("node:fs").then((fs) => fs.realpathSync("/tmp"))]);
  });

  test("Finder POSIX list keeps a dangling symlink in a multi-file copy", async () => {
    const { readDarwinClipboard } = await import("./clipboard");
    const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-clip-darwin-"));
    try {
      const real = path.join(dir, "real.txt");
      writeFileSync(real, "x");
      const dangling = path.join(dir, "dangling.txt");
      symlinkSync(path.join(dir, "no-such-target"), dangling);
      const run = async (bin: string, args: string[]): Promise<string | null> => {
        if (bin === "/usr/bin/osascript" && args[1] === "clipboard info") return "«class furl», 30";
        if (bin === "/usr/bin/osascript") return `${dangling}\n${real}\n`;
        return null;
      };
      const got = await readDarwinClipboard(() => {}, run);
      // the dangling link keeps its unresolved path (realpath throws, the
      // fallback keeps p); the real file resolves through realpath
      expect(got?.paths).toEqual([dangling, realpathSync(real)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("text clipboard falls back to pbpaste plain paths", async () => {
    const { readDarwinClipboard } = await import("./clipboard");
    const run = async (bin: string, _args: string[]): Promise<string | null> =>
      bin === "pbpaste" ? "/tmp\nhello\n" : "string, 5";
    const got = await readDarwinClipboard(() => {}, run);
    expect(got?.paths.length).toBe(1);
  });

  test("garbage clipboard yields null", async () => {
    const { readDarwinClipboard } = await import("./clipboard");
    expect(
      await readDarwinClipboard(
        () => {},
        async () => "hello\n",
      ),
    ).toBeNull();
    expect(
      await readDarwinClipboard(
        () => {},
        async () => null,
      ),
    ).toBeNull();
  });

  test("publish sends bare payload through pbcopy", async () => {
    const { publishPathsToSystemClipboard } = await import("./clipboard");
    let cmd = "";
    let payload = "";
    const fakeSpawn = ((_c: string, _a: string[]) => {
      cmd = _c;
      return { stdin: { end: (s: string) => (payload = s) }, unref: () => {} };
    }) as unknown as Parameters<typeof publishPathsToSystemClipboard>[3];
    publishPathsToSystemClipboard("copy", [{ path: "/tmp" }], () => {}, fakeSpawn, "darwin");
    expect(cmd).toBe("pbcopy");
    // darwin publishes the realpath (macOS symlinks /tmp → /private/tmp)
    const { realpathSync } = await import("node:fs");
    expect(payload).toBe(realpathSync("/tmp"));
  });
});
