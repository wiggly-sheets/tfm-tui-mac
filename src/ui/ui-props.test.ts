import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { chmod as fsChmod } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Box, Yoga } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { makeProps } from "./ui-props";
import { tildePath } from "../lib/uiutil";
import { makeDialogs } from "./ui-dialogs";
import { makeFloats } from "./floats";
import { defaultConfig } from "../config/config-schema";
import { dirWalkStats, fmtBytes } from "../fs/propsinfo";
import { starExec, type StarExec } from "../fs/starred";
import type { Theme } from "../config/config";
import type { ListEntry } from "./ui-menu";

// Headless widget test (createTestRenderer pilot: ui-menu.test.ts). Pins the
// properties dialog through the PUBLIC makeProps surface: single-file layout
// (name/size/perms rows), the nautilus-style permissions editor driving REAL
// chmods on a sandboxed file, exec-capable detection + the execute toggle,
// star/bookmark persistence (sandboxed $XDG_* registries), and the
// multi-selection aggregate. Dialog skeleton + floats are the REAL modules
// (fake-guard rule: mirror the collaborators).

const colors = defaultConfig.theme as Theme & Record<string, any>;

let t: TestRendererSetup;
let liveColors: Theme & Record<string, any>;
let liveStyle: "solid" | "outline" | "outline-partial";
let liveTermW: number;
// every makeIconSlot call's states, in order — the ONLY way to see what bg a
// raster will flatten onto (the handle's spec is not mounted)
let slotStates: Array<{ name: string; states: any[] }>;
let sandbox: string;
let saved: Record<string, string | undefined>;
let floats: ReturnType<typeof makeFloats>;
let props: ReturnType<typeof makeProps>;
let iconStates: Array<{ spec: any; idx: number }>;
let contextMenus: Array<{ title: string; entries: ListEntry[] }>;
let statusMsgs: string[];
let renderAllCount: number;
let thumbJobs: Array<{ slotId: string; [k: string]: unknown }> = [];
let iconIdSeq = 0;
// mouse pointer shapes requested through the ctx seam (OSC 22 sink)
const pointers: string[] = [];
let fileA: string;
let fileSh: string;
let dirD: string;
// the directory-walk seam the props dialog drives. Swapped per test so a
// walk can be HELD OPEN — the generation guard is only observable when the
// walk resolves AFTER the dialog moved on.
let dirStatsImpl: typeof dirWalkStats = dirWalkStats;
// the chmod seam for the permissions editor: swapped per test so a chmod can
// be HELD OPEN (same reason dirStatsImpl exists — the generation guard is
// only observable when the settle lands after the dialog moved on)
let chmodImpl: ((path: string, mode: number) => Promise<void>) | null = null;
// the star-exec seam: swapped per test so the adopt read can be gated/forced
let starExecImpl: StarExec | null = null;

const byId = (id: string) => t.renderer.root.findDescendantById(id);
const text = (id: string): string => {
  const n: any = byId(id);
  const c = n?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c?.chunks)) return c.chunks.map((x: any) => x?.text ?? "").join("");
  return c?.text ?? "";
};
const hexInts = (hex: string): number[] => {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 255];
};
const bgInts = (id: string): number[] => {
  const n: any = byId(id);
  return n?.backgroundColor ? [...n.backgroundColor.toInts()] : [0, 0, 0, 0];
};
const fire = (id: string, type: string) =>
  (byId(id) as any).processMouseEvent({
    type,
    button: 0,
    x: 0,
    y: 0,
    modifiers: { shift: false, alt: false, ctrl: false },
  });
// yield until the async stat/readdir pass lands. setImmediate polling is the
// mechanism; the ceiling only bounds a genuinely stuck promise (a spawned
// lsblk can take a while), it is not the expected wait.
const settle = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
};

beforeAll(async () => {
  // 32 rows: the multi dialog's name list + "…and N more" row must fit
  t = await createTestRenderer({ width: 90, height: 32 });
  saved = {
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  sandbox = mkdtempSync(path.join(os.tmpdir(), "tfm-props-test-"));
  // starred.list -> XDG_STATE_HOME/tfm; gtk bookmarks -> XDG_CONFIG_HOME/gtk-3.0
  process.env.XDG_STATE_HOME = path.join(sandbox, "state");
  process.env.XDG_CONFIG_HOME = path.join(sandbox, "config");
  mkdirSync(path.join(sandbox, "state"), { recursive: true });
  mkdirSync(path.join(sandbox, "config"), { recursive: true });

  fileA = path.join(sandbox, "f.txt");
  writeFileSync(fileA, "hello");
  chmodSync(fileA, 0o644);
  fileSh = path.join(sandbox, "tool.sh");
  writeFileSync(fileSh, "#!/bin/sh\necho hi\n");
  chmodSync(fileSh, 0o755);
  dirD = path.join(sandbox, "d");
  mkdirSync(dirD);

  iconStates = [];
  contextMenus = [];
  statusMsgs = [];
  slotStates = [];
  renderAllCount = 0;
  floats = makeFloats();
  liveColors = colors;
  liveStyle = "solid";
  liveTermW = 90;

  const dialogs = makeDialogs({
    byId,
    rootAdd: (node) => t.renderer.root.add(node),
    stripSelectable: () => {},
    termH: () => 24,
    termW: () => liveTermW,
    uiStyle: () => liveStyle,
    colors: () => liveColors,
    closeFileMenu: () => {},
    setPointer: (s) => void pointers.push(s),
  });

  props = makeProps({
    byId,
    openDialog: dialogs.openDialog,
    closeDialog: dialogs.closeDialog,
    setTextOnId: (id, s) => {
      const n: any = byId(id);
      if (n) {
        try {
          n.content = s;
        } catch {}
      }
    },
    setOnId: (id, fn) => {
      const n: any = byId(id);
      if (n) {
        try {
          fn(n);
        } catch {}
      }
    },
    stripSelectable: () => {},
    drainIconQueue: () => {},
    drainThumbs: () => {},
    pushThumbJob: (job) => {
      thumbJobs.push(job);
    },
    nextIconId: () => `icon-${++iconIdSeq}`,
    escHintBtn: (id) => Box({ id, width: 3, height: 1 }),
    closeFileMenu: () => {},
    openContextMenu: (_x, _y, title, entries) => {
      contextMenus.push({ title, entries });
    },
    floats,
    renderAll: () => {
      renderAllCount++;
    },
    notify: (msg, title, level) => {
      statusMsgs.push(`${title}:${level}:${msg}`);
    },
    uiStyle: () => liveStyle,
    colors: () => liveColors,
    home: os.homedir(),
    termW: () => liveTermW,
    makeIconSlot: (
      name: string,
      states: any,
      heightCells?: number,
      initialState?: number,
      onMouseDown?: (ev: any) => void,
    ) => {
      // recorded before the fake handle: `states` is exactly what a real drain
      // flattens each raster onto (bg included)
      slotStates.push({ name, states });
      // mirrors ui-slots: a fixed-size Box hit area carrying the id + handler
      return {
        el: Box({ id: `slot-${name}`, width: 2, height: heightCells ?? 1, onMouseDown }),
        slotId: `slot-${name}`,
        spec: { slotId: `slot-${name}`, name, heightCells: heightCells ?? 1, states, initialState: initialState ?? 0 },
      };
    },
    setIconState: (spec, idx) => {
      iconStates.push({ spec, idx });
      return true;
    },
    fallbackGlyphFor: () => "file",
    isTtyMode: () => false,
    forceGlyph: () => false,
    cellMetrics: () => ({ aspect: 0.5 }),
    dirStats: (root) => dirStatsImpl(root),
    chmodFn: (p, m) => (chmodImpl ? chmodImpl(p, m) : fsChmod(p, m)),
    starExecFn: (bin, args, opts) => (starExecImpl ?? starExec)(bin, args, opts),
    setPointer: (s) => void pointers.push(s),
  });
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(sandbox, { recursive: true, force: true });
  t.renderer.destroy();
});

const down = (id: string) => {
  // mirrors the real MouseEvent contract: stopPropagation flips the flag the
  // bubble walk reads — otherwise the click reaches the dialog scrim and
  // closes it mid-test
  let stopped = false;
  (byId(id) as any).processMouseEvent({
    type: "down",
    button: 0,
    x: 0,
    y: 0,
    modifiers: { shift: false, alt: false, ctrl: false },
    stopPropagation: () => {
      stopped = true;
    },
    get propagationStopped() {
      return stopped;
    },
  });
};

describe("single-file properties", () => {
  test("mounts the dialog: name, size, perm rows paint; floats owns the layer", async () => {
    props.openProperties(fileA);
    await t.renderOnce();
    expect(byId("tfm-props")).toBeTruthy();
    expect(byId("tfm-props-panel")).toBeTruthy();
    expect(props.isOpen()).toBe(true);
    expect(floats.isOpen("props")).toBe(true);
    const frame = t.captureCharFrame();
    expect(frame).toContain("f.txt");
    expect(frame).toContain("5 B (5 bytes)");
    expect(frame).toContain("read, write"); // 0o644 owner
  });

  test("closeProps tears the dialog down through floats", async () => {
    props.closeProps();
    await t.renderOnce();
    expect(byId("tfm-props")).toBeFalsy();
    expect(props.isOpen()).toBe(false);
    expect(floats.isOpen("props")).toBe(false);
  });

  test("closeProps restores default (hovered toggles have no out)", async () => {
    pointers.length = 0;
    props.openProperties(fileA);
    await t.renderOnce();
    fire("tfm-props-star", "move");
    await t.renderOnce();
    expect(pointers).toEqual(["pointer"]);
    props.closeProps();
    await t.renderOnce();
    expect(pointers).toEqual(["pointer", "default"]);
  });

  test("source-gone target toasts instead of blinking", async () => {
    statusMsgs.length = 0;
    props.openProperties(path.join(sandbox, "vanished.txt"));
    await t.renderOnce();
    expect(props.isOpen()).toBe(false);
    expect(statusMsgs).toContain("properties:error:Can't show properties (source gone)");
  });

  test("a vanished multi-selection also toasts instead of a silent no-op", async () => {
    statusMsgs.length = 0;
    props.openProperties([path.join(sandbox, "gone-a.txt"), path.join(sandbox, "gone-b.txt")]);
    await t.renderOnce();
    expect(props.isOpen()).toBe(false);
    expect(statusMsgs).toContain("properties:error:Can't show properties (source gone)");
  });

  test("narrow terminals clamp the panel to termW-2", async () => {
    liveTermW = 40;
    try {
      props.openProperties(fileA);
      await t.renderOnce();
      const panel = byId("tfm-props-panel") as any;
      // the panel's renderable width reports its content box; the clamped
      // design width (termW-2 = 38) is the ceiling
      expect(panel.width).toBeLessThanOrEqual(40 - 2);
      expect(panel.width).toBeLessThan(46);
    } finally {
      props.closeProps();
      liveTermW = 90;
      await t.renderOnce();
    }
  });

  test("exec checkbox only exists for exec-capable files (shebang/ext/mode)", async () => {
    props.openProperties(fileA);
    await t.renderOnce();
    expect(byId("tfm-props-exec")).toBeFalsy(); // .txt, 644, no shebang
    props.closeProps();
    await t.renderOnce();

    props.openProperties(fileSh);
    await t.renderOnce();
    expect(byId("tfm-props-exec")).toBeTruthy();
  });

  test("clicking the execute row chmods the real file and repaints the perm words", async () => {
    props.openProperties(fileSh);
    await t.renderOnce();
    down("tfm-props-exec"); // 0o755 -> strips all exec bits
    // settle on the UI repaint, not the disk: the chmod syscall lands before
    // the promise continuation refreshes the perm words
    await settle(() => text("tfm-props-perm-owner-words") === "read, write");
    await t.renderOnce();
    expect(text("tfm-props-perm-owner-words")).toBe("read, write"); // "run" gone
    // click again: exec-capable via shebang -> re-adds u+x (go+x follow r)
    down("tfm-props-exec");
    await settle(() => text("tfm-props-perm-owner-words") === "read, write, run");
    props.closeProps();
    await t.renderOnce();
  });

  test("perm class menu opens with the three access options and applies them", async () => {
    props.openProperties(fileA);
    await t.renderOnce();
    down("tfm-props-perm-owner");
    expect(contextMenus.length).toBe(1);
    const labels = contextMenus[0]!.entries.map((e) => e.label);
    expect(labels.some((l) => l!.includes("read & write"))).toBe(true);
    expect(labels.some((l) => l!.includes("read-only"))).toBe(true);
    expect(labels.some((l) => l!.includes("none"))).toBe(true);

    contextMenus[0]!.entries.find((e) => e.label!.includes("none"))!.action();
    await settle(() => text("tfm-props-perm-owner-words") === "no access");
    // restore
    contextMenus[0]!.entries.find((e) => e.label!.includes("read & write"))!.action();
    await settle(() => text("tfm-props-perm-owner-words") === "read, write");
    props.closeProps();
    await t.renderOnce();
  });

  test("symlink to file: perms editor shows TARGET mode, chmod lands on target", async () => {
    const target = path.join(sandbox, "perm-link-target.txt");
    writeFileSync(target, "x");
    chmodSync(target, 0o600);
    const link = path.join(sandbox, "perm-link.txt");
    try {
      symlinkSync(target, link);
    } catch {
      return;
    }
    props.openProperties(link);
    await t.renderOnce();
    // the link's own mode is 0777; the editor must show the target's 0600
    expect(text("tfm-props-perm-owner-words")).toBe("read, write");
    expect(text("tfm-props-perm-group-words")).toBe("no access");
    expect(text("tfm-props-perm-others-words")).toBe("no access");
    expect(byId("tfm-props-exec")).toBeFalsy(); // link exec bits must not trigger it
    contextMenus.length = 0;
    down("tfm-props-perm-group");
    contextMenus[0]!.entries.find((e) => e.label!.includes("read & write"))!.action();
    await settle(() => (lstatSync(target).mode & 0o777) === 0o660);
    await settle(() => text("tfm-props-perm-group-words") === "read, write");
    props.closeProps();
    await t.renderOnce();
  });

  test("dangling symlink: properties opens with no perms editor", async () => {
    const link = path.join(sandbox, "perm-dangling.txt");
    try {
      symlinkSync(path.join(sandbox, "no-such-perm-target"), link);
    } catch {
      return;
    }
    props.openProperties(link);
    await t.renderOnce();
    expect(props.isOpen()).toBe(true);
    expect(byId("tfm-props-perm-owner")).toBeFalsy();
    expect(byId("tfm-props-exec")).toBeFalsy();
    props.closeProps();
    await t.renderOnce();
  });

  test("symlink to directory: perm words say enter (follow isDir), not run", async () => {
    const dtarget = path.join(sandbox, "perm-link-dir");
    mkdirSync(dtarget, { recursive: true });
    chmodSync(dtarget, 0o755);
    const link = path.join(sandbox, "perm-link-dir-link");
    try {
      symlinkSync(dtarget, link);
    } catch {
      return;
    }
    props.openProperties(link);
    await t.renderOnce();
    expect(text("tfm-props-perm-owner-words")).toBe("read, write, enter");
    props.closeProps();
    await t.renderOnce();
  });

  test("starring toggles the registry (sandboxed $XDG_STATE_HOME)", async () => {
    props.openProperties(fileA);
    await t.renderOnce();
    down("slot-star");
    const listPath = path.join(sandbox, "state", "tfm", "starred.list");
    await settle(() => existsSync(listPath) && readFileSync(listPath, "utf8").includes(fileA));
    down("slot-star"); // unstar
    await settle(() => !readFileSync(listPath, "utf8").includes(fileA));
    props.closeProps();
    await t.renderOnce();
  });

  test("a rejected star platform write reverts the icon, rolls the registry back, and toasts", async () => {
    // darwin without the `tag` CLI is the designed registry-as-truth case
    // (no platform exec runs at all), so there is no failure to paint back
    if (process.platform === "darwin" && !Bun.which("tag")) return;
    const target = path.join(sandbox, "star-fail.txt");
    writeFileSync(target, "x");
    statusMsgs.length = 0;
    const listPath = path.join(sandbox, "state", "tfm", "starred.list");
    const starListed = (): boolean => existsSync(listPath) && readFileSync(listPath, "utf8").includes(target);
    // reads miss (adopt is a no-op); every platform WRITE rejects
    starExecImpl = async (bin, args) => {
      if (bin === "mdls") return { stdout: "()" };
      if (bin === "gio" && args[0] === "info") return { stdout: "" };
      throw new Error("platform write failed");
    };
    try {
      props.openProperties(target);
      await t.renderOnce();
      await new Promise((r) => setTimeout(r, 30));
      await t.renderOnce();
      expect(starListed()).toBe(false);
      down("slot-star"); // optimistic star: icon flips on immediately
      await settle(() => statusMsgs.some((m) => m.startsWith("properties:error:star write failed")));
      // the settle reverts the optimistic paint (idx back to off) ...
      await settle(() => iconStates.filter((s) => s.spec?.slotId === "slot-star").at(-1)?.idx === 0);
      // ... and the registry never keeps the star the platform rejected
      await settle(() => !starListed());
      props.closeProps();
      await t.renderOnce();
    } finally {
      starExecImpl = null;
      props.closeProps();
      await t.renderOnce();
    }
  });

  test("directories get a bookmark toggle that writes the gtk bookmarks file", async () => {
    props.openProperties(dirD);
    await t.renderOnce();
    expect(byId("tfm-props-bm")).toBeTruthy(); // dirs only
    const bmPath = path.join(sandbox, "config", "gtk-3.0", "bookmarks");
    down("slot-bookmark");
    await settle(() => existsSync(bmPath) && readFileSync(bmPath, "utf8").includes(dirD));
    // renderAll fires after setBookmarked -> loadSystemPlaces (spawns lsblk)
    await settle(() => renderAllCount > 0);
    props.closeProps();
    await t.renderOnce();
  });

  test("a rejected bookmark write toasts, reverts the icon, and re-renders", async () => {
    const gtkDir = path.join(sandbox, "config", "gtk-3.0");
    const aside = path.join(sandbox, "config", "gtk-3.0-aside");
    const bmPath = path.join(gtkDir, "bookmarks");
    const wasOn = existsSync(bmPath) && readFileSync(bmPath, "utf8").includes(dirD);
    if (existsSync(gtkDir)) renameSync(gtkDir, aside);
    // a regular file where the gtk-3.0 directory must be: setBookmarked's
    // mkdir/write then reject for real
    writeFileSync(gtkDir, "not a directory");
    statusMsgs.length = 0;
    const rendersBefore = renderAllCount;
    try {
      props.openProperties(dirD);
      await t.renderOnce();
      down("slot-bookmark");
      await settle(() => statusMsgs.some((m) => m.startsWith("bookmark:error:")));
      await settle(() => iconStates.filter((s) => s.spec?.slotId === "slot-bookmark").at(-1)?.idx === (wasOn ? 1 : 0));
      expect(renderAllCount).toBeGreaterThan(rendersBefore);
    } finally {
      props.closeProps();
      await t.renderOnce();
      rmSync(gtkDir, { force: true });
      if (existsSync(aside)) renameSync(aside, gtkDir);
    }
  });

  test("rapid bookmark toggles serialize to the last click", async () => {
    const bmPath = path.join(sandbox, "config", "gtk-3.0", "bookmarks");
    const wasOn = existsSync(bmPath) && readFileSync(bmPath, "utf8").includes(dirD);
    props.openProperties(dirD);
    await t.renderOnce();
    const rendersBefore = renderAllCount;
    down("slot-bookmark");
    down("slot-bookmark");
    down("slot-bookmark");
    await settle(() => renderAllCount >= rendersBefore + 3);
    const on = existsSync(bmPath) && readFileSync(bmPath, "utf8").includes(dirD);
    expect(on).toBe(!wasOn);
    expect(iconStates.filter((s) => s.spec?.slotId === "slot-bookmark").at(-1)?.idx).toBe(wasOn ? 0 : 1);
    props.closeProps();
    await t.renderOnce();
  });

  test("hovering star/bookmark flips the raster state AND the wrapper surface", async () => {
    props.openProperties(dirD);
    await t.renderOnce();
    // the raster bakes its bg, so a wrapper that only swapped the raster would
    // leave a stale square; the hover bit is the top half of the toggle index
    // (idx = on*1 + hover*2 — see ui-slots.toggleIconState)
    const hoverIdx = () => iconStates.filter((s) => s.spec?.slotId === "slot-star").at(-1)?.idx;
    const bmHoverIdx = () => iconStates.filter((s) => s.spec?.slotId === "slot-bookmark").at(-1)?.idx;
    iconStates.length = 0;
    expect(bgInts("tfm-props-star")).toEqual(hexInts(colors.sidebarBg));
    fire("tfm-props-star", "move");
    expect(bgInts("tfm-props-star")).toEqual(hexInts(colors.hoverBg));
    expect(hoverIdx()).toBeGreaterThanOrEqual(2);
    fire("tfm-props-star", "out");
    expect(bgInts("tfm-props-star")).toEqual(hexInts(colors.sidebarBg));
    expect(hoverIdx()).toBeLessThan(2);

    // dirs also get the bookmark toggle, wired through the same helper
    iconStates.length = 0;
    fire("tfm-props-bm", "move");
    expect(bgInts("tfm-props-bm")).toEqual(hexInts(colors.hoverBg));
    expect(bmHoverIdx()).toBeGreaterThanOrEqual(2);
    fire("tfm-props-bm", "out");
    expect(bgInts("tfm-props-bm")).toEqual(hexInts(colors.sidebarBg));
    props.closeProps();
    await t.renderOnce();
  });

  test("dialog rasters flatten onto the dialog fill, never the canvas (outline-partial)", async () => {
    // The dialog is FILLED in outline-partial (floatSurface), while chrome has
    // no rest fill there — so the chrome flatten target (canvas bg) baked a
    // visible square behind every icon in this dialog. Role "float" is the fix;
    // the check is that no dialog raster targets the canvas bg.
    liveStyle = "outline-partial";
    try {
      const restBg = (name: string) =>
        slotStates.filter((s) => s.name === name).at(-1)?.states[0]?.bg as string | undefined;
      const lastStates = (name: string) => slotStates.filter((s) => s.name === name).at(-1)?.states ?? [];
      const noCanvasRasters = () => {
        for (const { name, states } of slotStates) {
          for (const st of states) expect([name, st.bg]).not.toEqual([name, colors.bg]);
        }
      };

      slotStates.length = 0;
      props.openProperties(dirD);
      await t.renderOnce();
      expect(restBg("star")).toBe(colors.sidebarBg);
      expect(restBg("bookmark")).toBe(colors.sidebarBg);
      expect(restBg("folder")).toBe(colors.sidebarBg); // the big hero raster
      noCanvasRasters();
      // hover states keep the shared cue in every style
      expect(lastStates("star")[2]?.bg).toBe(colors.hoverBg);
      props.closeProps();
      await t.renderOnce();

      // the perms editor's raster checkboxes (exec-capable file only) too
      slotStates.length = 0;
      props.openProperties(fileSh);
      await t.renderOnce();
      expect(restBg("checkbox-blank")).toBe(colors.sidebarBg);
      expect(restBg("checkbox-marked")).toBe(colors.sidebarBg);
      noCanvasRasters();
      props.closeProps();
      await t.renderOnce();
    } finally {
      liveStyle = "solid";
    }
  });

  test("directory size resolves async from the dir walk", async () => {
    writeFileSync(path.join(dirD, "blob"), "x".repeat(2048));
    props.openProperties(dirD);
    await t.renderOnce();
    await settle(() => text("tfm-props-size").includes("2.0 KB"));
    props.closeProps();
    await t.renderOnce();
  });
});

describe("multi-selection properties", () => {
  test("aggregates count + size, caps the name list at 6", async () => {
    const many = Array.from({ length: 8 }, (_, i) => {
      const p = path.join(sandbox, `m${i}.dat`);
      writeFileSync(p, "z".repeat(1024));
      return p;
    });
    props.openProperties(many);
    await t.renderOnce();
    const frame = t.captureCharFrame();
    expect(frame).toContain("8 items selected");
    expect(frame).toContain("8.0 KB");
    expect(frame).toContain("m5.dat");
    expect(frame).not.toContain("m6.dat");
    expect(frame).toContain("…and 2 more");
    props.closeProps();
    await t.renderOnce();
  });

  test("link+target aggregates on-disk cost (link bytes, not double target)", async () => {
    const f = path.join(sandbox, "linkdisk.bin");
    writeFileSync(f, "hello world"); // 11 bytes
    const link = path.join(sandbox, "linkdisk-link.bin");
    try {
      symlinkSync(f, link);
    } catch {
      return;
    }
    const { fmtBytes } = await import("../fs/propsinfo");
    const total = lstatSync(f).size + lstatSync(link).size;
    props.openProperties([f, link]);
    await t.renderOnce();
    await settle(() => text("tfm-props-size").includes(fmtBytes(total)));
    expect(text("tfm-props-size")).toContain(fmtBytes(total));
    props.closeProps();
    await t.renderOnce();
  });

  test("hardlink pair counts shared bytes once (inode dedupe)", async () => {
    const f = path.join(sandbox, "harddisk.bin");
    writeFileSync(f, "hello world"); // 11 bytes
    const g = path.join(sandbox, "harddisk-link.bin");
    try {
      linkSync(f, g);
    } catch {
      return;
    }
    const { fmtBytes } = await import("../fs/propsinfo");
    props.openProperties([f, g]);
    await t.renderOnce();
    await settle(() => text("tfm-props-size").includes(fmtBytes(11)));
    expect(text("tfm-props-size")).toContain(fmtBytes(11));
    props.closeProps();
    await t.renderOnce();
  });

  test("a single surviving path falls back to the single dialog", async () => {
    props.openProperties([fileA]);
    await t.renderOnce();
    const frame = t.captureCharFrame();
    expect(frame).toContain("f.txt");
    expect(frame).not.toContain("items selected");
    props.closeProps();
    await t.renderOnce();
  });
});

describe("image hero centering", () => {
  test("the thumbnail slot centers its raster (parity with grid/list slots)", async () => {
    const img = path.join(sandbox, "pic.png");
    writeFileSync(img, "x");
    thumbJobs = [];
    props.openProperties(img);
    await settle(() => thumbJobs.length > 0);
    const job = thumbJobs.at(-1)!;
    const slot: any = byId(job.slotId);
    expect(slot).toBeTruthy();
    // a raster narrower than the slot must center, not hug the left edge
    expect(slot.yogaNode.getFlexDirection()).toBe(Yoga.FLEX_DIRECTION_ROW);
    expect(slot.yogaNode.getJustifyContent()).toBe(Yoga.JUSTIFY_CENTER);
    props.closeProps();
  });

  test("the hero row shifts thumbnails one cell left (image width lands centered)", async () => {
    const img = path.join(sandbox, "pic2.png");
    writeFileSync(img, "x");
    thumbJobs = [];
    props.openProperties(img);
    await settle(() => thumbJobs.length > 0);
    const slot: any = byId(thumbJobs.at(-1)!.slotId);
    const heroRow: any = slot?.parent;
    expect(heroRow?.yogaNode?.getPadding?.(Yoga.EDGE_RIGHT)?.value ?? 0).toBe(2);
    props.closeProps();
  });

  test("the icon hero shifts the same cell (same raster anchoring)", async () => {
    props.openProperties(fileA);
    await t.renderOnce();
    const slot: any = byId("slot-file-document");
    const heroRow: any = slot?.parent;
    expect(slot).toBeTruthy();
    expect(heroRow?.yogaNode?.getPadding?.(Yoga.EDGE_RIGHT)?.value ?? 0).toBe(2);
    props.closeProps();
  });

  test("the multi-select hero shifts the same cell", async () => {
    props.openProperties([fileA, fileSh]);
    await t.renderOnce();
    const slot: any = byId("slot-select-all");
    const heroRow: any = slot?.parent;
    expect(slot).toBeTruthy();
    expect(heroRow?.yogaNode?.getPadding?.(Yoga.EDGE_RIGHT)?.value ?? 0).toBe(2);
    props.closeProps();
  });

  test("repaint() rebuilds the open dialog with live colors", async () => {
    props.openProperties(fileA);
    await t.renderOnce();
    expect(props.isOpen()).toBe(true);
    const prev = liveColors;
    liveColors = { ...colors, sidebarBg: "#101020" } as Theme & Record<string, any>;
    try {
      props.repaint();
      await t.renderOnce();
      // still open on the same file, panel carries the new palette
      expect(props.isOpen()).toBe(true);
      expect(floats.isOpen("props")).toBe(true);
      const panel = byId("tfm-props-panel") as any;
      const bg = panel.backgroundColor;
      const ints = typeof bg === "string" ? bg : [...bg.toInts()];
      expect(ints).toEqual([0x10, 0x10, 0x20, 255]);
      expect(t.captureCharFrame()).toContain("f.txt");
    } finally {
      liveColors = prev;
      props.closeProps();
    }
  });

  test("repaint() is a no-op when closed", async () => {
    props.closeProps();
    expect(() => props.repaint()).not.toThrow();
    expect(byId("tfm-props")).toBeFalsy();
  });
});

describe("hero thumbnail for symlink-to-image targets", () => {
  test("pushes a probe job (probe=link, 0/0 placeholders), never link-own size/mtime", async () => {
    const target = path.join(sandbox, "hero-link-target.png");
    writeFileSync(target, "x");
    const link = path.join(sandbox, "hero-link.png");
    try {
      symlinkSync(target, link);
    } catch {
      return;
    }
    thumbJobs = [];
    props.openProperties(link);
    await settle(() => thumbJobs.length > 0);
    const job: any = thumbJobs.at(-1)!;
    expect(job.path).toBe(link);
    // grid convention for links: probe follows the link in the drain, so the
    // raster keys on the TARGET's stat (a target edit re-rasters instead of
    // serving the link-stat-keyed raster forever)
    expect(job.probe).toBe(link);
    expect(job.size).toBe(0);
    expect(job.mtimeMs).toBe(0);
    const { probeThumbStat } = await import("./ui-slots");
    const before = await probeThumbStat(link);
    expect(before?.size).toBe(lstatSync(target).size);
    writeFileSync(target, "xxxxx");
    const after = await probeThumbStat(link);
    expect(after?.size).toBe(5);
    expect(after?.size).not.toBe(before?.size);
    props.closeProps();
    await t.renderOnce();
  });

  test("oversize target still queues a probe job; oversize regular file queues none", async () => {
    const bigTarget = path.join(sandbox, "hero-big-target.png");
    writeFileSync(bigTarget, "");
    truncateSync(bigTarget, 26214400 + 1);
    const bigLink = path.join(sandbox, "hero-big-link.png");
    try {
      symlinkSync(bigTarget, bigLink);
    } catch {
      return;
    }
    thumbJobs = [];
    props.openProperties(bigLink);
    await settle(() => thumbJobs.length > 0);
    // the 25 MiB gate must NOT run on the link's own (small) size: the probe
    // decides in the drain, where an oversize target keeps its icon
    expect((thumbJobs.at(-1) as any).probe).toBe(bigLink);
    props.closeProps();
    await t.renderOnce();

    const bigFile = path.join(sandbox, "hero-big-regular.png");
    writeFileSync(bigFile, "");
    truncateSync(bigFile, 26214400 + 1);
    thumbJobs = [];
    props.openProperties(bigFile);
    await t.renderOnce();
    expect(thumbJobs).toEqual([]);
    props.closeProps();
    await t.renderOnce();
  });
});

describe("the properties dialog's generation guard", () => {
  // The aggregate size of a folder arrives ASYNCHRONOUSLY. If the dialog is
  // closed and reopened meanwhile, the FIRST dialog's counts must never land
  // in the SECOND one.
  const heldWalk = (result: { bytes: number; files: number; folders: number }) => {
    const real = dirStatsImpl;
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    dirStatsImpl = async () => {
      await gate;
      return result;
    };
    return {
      release: () => release?.(),
      restore: () => {
        dirStatsImpl = real;
      },
    };
  };

  test("a stale multi-selection walk does not paint into a reopened dialog", async () => {
    const dirWalk = path.join(sandbox, "walk-multi");
    mkdirSync(dirWalk, { recursive: true });
    writeFileSync(path.join(dirWalk, "blob"), "x".repeat(4096));
    const walk = heldWalk({ bytes: 4096, files: 1, folders: 0 });
    try {
      props.openProperties([fileA, dirWalk]);
      await t.renderOnce();
      expect(text("tfm-props-size")).toContain("calculating");
      props.closeProps();
      await t.renderOnce();
      props.openProperties(fileSh);
      await t.renderOnce();
      walk.release();
      await new Promise((r) => setTimeout(r, 30));
      await t.renderOnce();
      expect(text("tfm-props-size")).toContain(fmtBytes(lstatSync(fileSh).size));
      expect(text("tfm-props-size")).not.toContain("4.0 KB");
    } finally {
      walk.restore();
      props.closeProps();
      await t.renderOnce();
    }
  });

  test("a stale single-target walk does not paint into a reopened multi dialog", async () => {
    const dirWalk = path.join(sandbox, "walk-single");
    mkdirSync(dirWalk, { recursive: true });
    writeFileSync(path.join(dirWalk, "blob"), "x".repeat(4096));
    const walk = heldWalk({ bytes: 4096, files: 1, folders: 0 });
    try {
      props.openProperties(dirWalk);
      await t.renderOnce();
      expect(text("tfm-props-size")).toContain("calculating");
      props.closeProps();
      await t.renderOnce();
      props.openProperties([fileA, fileSh]);
      await t.renderOnce();
      const mine = lstatSync(fileA).size + lstatSync(fileSh).size;
      expect(text("tfm-props-size")).toContain(fmtBytes(mine));
      walk.release();
      await new Promise((r) => setTimeout(r, 30));
      await t.renderOnce();
      expect(text("tfm-props-size")).toContain(fmtBytes(mine));
      expect(text("tfm-props-size")).not.toContain("4.0 KB");
    } finally {
      walk.restore();
      props.closeProps();
      await t.renderOnce();
    }
  });

  test("a stale single-target walk does not paint into a reopened single dialog", async () => {
    const dirWalk = path.join(sandbox, "walk-single2");
    mkdirSync(dirWalk, { recursive: true });
    writeFileSync(path.join(dirWalk, "blob"), "x".repeat(4096));
    const walk = heldWalk({ bytes: 4096, files: 1, folders: 0 });
    try {
      props.openProperties(dirWalk);
      await t.renderOnce();
      props.closeProps();
      await t.renderOnce();
      props.openProperties(fileA);
      await t.renderOnce();
      walk.release();
      await new Promise((r) => setTimeout(r, 30));
      await t.renderOnce();
      expect(text("tfm-props-size")).toContain(fmtBytes(lstatSync(fileA).size));
      expect(text("tfm-props-size")).not.toContain("4.0 KB");
    } finally {
      walk.restore();
      props.closeProps();
      await t.renderOnce();
    }
  });

  test("the CURRENT dialog's walk DOES paint", async () => {
    const dirWalk = path.join(sandbox, "walk-current");
    mkdirSync(dirWalk, { recursive: true });
    writeFileSync(path.join(dirWalk, "blob"), "x".repeat(4096));
    const walk = heldWalk({ bytes: 4096, files: 1, folders: 0 });
    try {
      props.openProperties(dirWalk);
      await t.renderOnce();
      walk.release();
      await new Promise((r) => setTimeout(r, 30));
      await t.renderOnce();
      expect(text("tfm-props-size")).toContain("4.0 KB");
    } finally {
      walk.restore();
      props.closeProps();
      await t.renderOnce();
    }
  });

  test("a stale chmod settle does not paint the old file's words into a reopened dialog", async () => {
    // fileA2: owner read+write (0o644, like fileA); fileB2: also 0o644, so
    // A's owner "none" settle ("no access") is visibly distinct from B's
    // untouched owner words ("read, write") if it ever paints into B.
    const a = path.join(sandbox, "perm-stale-a.txt");
    writeFileSync(a, "a");
    chmodSync(a, 0o644);
    const b = path.join(sandbox, "perm-stale-b.txt");
    writeFileSync(b, "b");
    chmodSync(b, 0o644);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const doRelease = (): void => release?.();
    chmodImpl = async (p, m) => {
      await gate;
      await fsChmod(p, m);
    };
    try {
      props.openProperties(a);
      await t.renderOnce();
      expect(text("tfm-props-perm-owner-words")).toBe("read, write");
      contextMenus.length = 0;
      down("tfm-props-perm-owner");
      contextMenus[0]!.entries.find((e) => e.label!.includes("none"))!.action();
      // chmod is now in flight behind the gate; swap the dialog to B
      props.closeProps();
      await t.renderOnce();
      props.openProperties(b);
      await t.renderOnce();
      expect(text("tfm-props-perm-owner-words")).toBe("read, write");
      // settle A's chmod for real, then let its continuation run
      doRelease();
      await settle(() => (lstatSync(a).mode & 0o777) === 0o044);
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      await t.renderOnce();
      expect(text("tfm-props-perm-owner-words")).toBe("read, write");
      expect(text("tfm-props-perm-group-words")).toBe("read");
      expect(text("tfm-props-perm-others-words")).toBe("read");
    } finally {
      doRelease();
      chmodImpl = null;
      chmodSync(a, 0o644);
      props.closeProps();
      await t.renderOnce();
    }
  });

  // the star adopt read runs through the ctx.starExecFn seam: the fake exec
  // reports an external star (mdls tag list / gio metadata) on demand, and
  // can HOLD the first read open across a dialog generation change
  const starFoundOut = (bin: string): { stdout: string } =>
    bin === "mdls" ? { stdout: "(Starred)" } : { stdout: "metadata::starred: true" };
  const starMissOut = (bin: string): { stdout: string } => (bin === "mdls" ? { stdout: "()" } : { stdout: "" });
  const starListed = (p: string): boolean => {
    const starListPath = path.join(sandbox, "state", "tfm", "starred.list");
    return existsSync(starListPath) && readFileSync(starListPath, "utf8").includes(p);
  };

  test("a stale star adopt does not repaint or re-add after a generation change", async () => {
    const target = path.join(sandbox, "star-stale.txt");
    writeFileSync(target, "x");
    expect(starListed(target)).toBe(false);
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const doRelease = (): void => release?.();
    let calls = 0;
    starExecImpl = async (bin) => {
      calls++;
      if (calls === 1) {
        await gate;
        return starFoundOut(bin);
      }
      return starMissOut(bin);
    };
    try {
      props.openProperties(target);
      await t.renderOnce();
      // a hover paint captures this dialog's star spec object
      fire("tfm-props-star", "move");
      const staleSpec = iconStates.filter((s) => s.spec?.slotId === "slot-star").at(-1)?.spec;
      expect(staleSpec).toBeTruthy();
      const stalePaints = (): number => iconStates.filter((s) => s.spec === staleSpec).length;
      const before = stalePaints();
      props.closeProps();
      await t.renderOnce();
      props.openProperties(target);
      await t.renderOnce();
      // the first dialog's adopt now resolves "found" — stale, must be dropped
      doRelease();
      await new Promise((r) => setTimeout(r, 30));
      await t.renderOnce();
      expect(stalePaints()).toBe(before);
      expect(starListed(target)).toBe(false);
    } finally {
      doRelease();
      starExecImpl = null;
      props.closeProps();
      await t.renderOnce();
    }
  });

  test("the current dialog's external star adopt still paints and registers", async () => {
    const target = path.join(sandbox, "star-adopt.txt");
    writeFileSync(target, "x");
    starExecImpl = async (bin) => starFoundOut(bin);
    try {
      props.openProperties(target);
      await t.renderOnce();
      await settle(() => starListed(target));
      await settle(() => iconStates.filter((s) => s.spec?.slotId === "slot-star").at(-1)?.idx === 1);
      down("slot-star"); // unstar: leave the registry as found
      await settle(() => !starListed(target));
    } finally {
      starExecImpl = null;
      props.closeProps();
      await t.renderOnce();
    }
  });
});

describe("location tilde (segment-aware)", () => {
  // props paints tildePath(path.dirname(target), home): a home-prefix sibling
  // must not collapse (/Users/Zebulon under home /Users/Zeb became ~ulon with
  // a plain string replace).
  test("home-prefix sibling stays intact; real home child collapses", () => {
    const home = "/Users/Zeb";
    expect(tildePath("/Users/Zebulon/x", home)).toBe("/Users/Zebulon/x");
    expect(tildePath(path.dirname("/Users/Zebulon/x"), home)).toBe("/Users/Zebulon");
    expect(tildePath("/Users/Zeb/x", home)).toBe("~/x");
    expect(tildePath(path.dirname("/Users/Zeb/x/y"), home)).toBe("~/x");
    expect(tildePath(home, home)).toBe("~");
  });
});
