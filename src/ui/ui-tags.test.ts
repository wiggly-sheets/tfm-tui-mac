import { describe, expect, test } from "bun:test";
import { Box } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { defaultConfig } from "../config/config-schema";
import type { Theme } from "../config/config";
import type { NodeLike } from "../lib/node-like";
import { mountTagsSection, TAG_ADD_ID, TAG_ERROR_ID, TAG_INPUT_ID, TAG_LIST_ID, type TagsDeps } from "./ui-tags";
import { destroyChildren } from "../lib/uiutil";

// Headless failure-honesty pins for the Properties tag editor: the `tag` CLI
// write/read, platform and starred registry are all injected fakes, so a
// rejected exec is observable without a Mac, a real CLI, or registry writes.
// The rule under test: list + starred registry move ONLY on a landed write.
// The fake mdls read resolves after a short real delay (like a spawn) while
// settle() keeps rendering — a microtask-fast read would add rows before the
// list materializes, which the live renderer loop never does.

const colors = defaultConfig.theme as Theme;

const textOf = (n: any): string => {
  const c = n?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c?.chunks)) return c.chunks.map((x: any) => x?.text ?? "").join("");
  return c?.text ?? "";
};

const collectText = (node: any, out: string[] = []): string[] => {
  const s = textOf(node);
  if (s) out.push(s);
  const count = node?.getChildrenCount?.() ?? 0;
  for (let i = 0; i < count; i++) collectText(node.getChildren()[i], out);
  return out;
};

// yield (rendering each poll) until the async mdls read / tag write lands
const settle = async (t: TestRendererSetup, cond: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms;
  for (;;) {
    await t.renderOnce();
    if (cond()) return;
    if (Date.now() >= deadline) break;
    await new Promise((r) => setImmediate(r));
  }
  expect(cond()).toBe(true);
};

const flush = async (t: TestRendererSetup, n = 6): Promise<void> => {
  for (let i = 0; i < n; i++) {
    await new Promise((r) => setImmediate(r));
    await t.renderOnce();
  }
};

type MkOpts = { mdls?: string; failFor?: string; whichNull?: boolean };

const mkDeps = (opts: MkOpts = {}) => {
  const starredAdded: string[] = [];
  const starredRemoved: string[] = [];
  const execCalls: Array<[string, string[]]> = [];
  const deps: TagsDeps = {
    platform: "darwin",
    which: () => (opts.whichNull ? null : "/opt/homebrew/bin/tag"),
    exec: async (bin, args) => {
      execCalls.push([bin, args]);
      if (opts.failFor && args.join(" ").includes(opts.failFor)) throw new Error("tag CLI failed");
    },
    run: async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { stdout: opts.mdls ?? "(Red)" };
    },
    starredAdd: async (p) => {
      starredAdded.push(p);
      return true;
    },
    starredRemove: async (p) => {
      starredRemoved.push(p);
      return true;
    },
  };
  return { deps, starredAdded, starredRemoved, execCalls };
};

// Stateful disk fake: exec applies to a per-path tag map unless it targets
// failFor (throws BEFORE landing, like a failed tag CLI exec); run re-reads
// the map, so a failure sync sees exactly what landed where. readCount lets
// a test prove the failure path re-read instead of serving the stale list.
const makeStatefulDisk = (deps: TagsDeps, initial: Record<string, string[]>, failFor: string) => {
  const disk = new Map<string, string[]>(Object.entries(initial).map(([p, ts]) => [p, [...ts]]));
  let reads = 0;
  deps.exec = async (_bin, args) => {
    const [op, tag, p] = args as [string, string, string];
    if (p === failFor) throw new Error("tag CLI failed");
    const cur = disk.get(p) ?? [];
    disk.set(p, op === "-a" ? [...cur, tag] : cur.filter((t) => t !== tag));
  };
  deps.run = async (_bin, args) => {
    reads++;
    await new Promise((r) => setTimeout(r, 5));
    const p = args[args.length - 1]!;
    return { stdout: `(${(disk.get(p) ?? []).join(", ")})` };
  };
  return { disk, reads: () => reads };
};

const mountEnv = async (t: TestRendererSetup, deps: TagsDeps, paths: string[] = ["/x/a.txt"]): Promise<any> => {
  const byId = (id: string): any => t.renderer.root.findDescendantById(id);
  // renderOnce materializes the panel (ui-grid.test pattern): children added
  // to an unmaterialized Box never land in the tree byId searches
  t.renderer.root.add(Box({ id: "tfm-tags-test-panel", width: 44, height: 14 }));
  await t.renderOnce();
  const panel = byId("tfm-tags-test-panel");
  const ctx = {
    byId,
    setOnId: (id: string, fn: (n: NodeLike) => void) => {
      const n = byId(id);
      if (n) {
        try {
          fn(n as NodeLike);
        } catch {}
      }
    },
    colors: () => colors,
    uiStyle: () => "solid" as const,
    setPointer: () => {},
  };
  mountTagsSection(ctx, panel as unknown as NodeLike, paths, deps);
  return { panel, byId, ctx };
};

const listTags = (byId: (id: string) => any): string[] => {
  const list = byId(TAG_LIST_ID);
  if (!list) return [];
  const out: string[] = [];
  const count = list.getChildrenCount();
  for (let i = 0; i < count; i++) {
    const row = byId(`tfm-props-tag-${i}`);
    if (row) out.push(textOf(row.getChildren()[0]).trim());
  }
  return out;
};

const errorText = (byId: (id: string) => any): string => textOf(byId(TAG_ERROR_ID));

const fireMouseDown = (node: any): void => {
  const fn = node.props?.onMouseDown ?? node.onMouseDown;
  if (typeof fn === "function") {
    fn({ stopPropagation() {} });
    return;
  }
  let stopped = false;
  node.processMouseEvent({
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

// Add via the Add button: the Enter wrapper lives on the creation-time input
// handle, which the materialized node does not share in this harness
const addViaButton = (byId: (id: string) => any, tag: string): void => {
  byId(TAG_INPUT_ID).value = tag;
  fireMouseDown(byId(TAG_ADD_ID));
};

const removeRow = (byId: (id: string) => any, tag: string): void => {
  const i = listTags(byId).indexOf(tag);
  expect(i).toBeGreaterThanOrEqual(0);
  fireMouseDown(byId(`tfm-props-tag-${i}`));
};

describe("mountTagsSection write honesty", () => {
  test("failed Starred add leaves tags + starred registry unchanged and shows the error", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved, execCalls } = mkDeps({ mdls: "(Red)", failFor: "Starred" });
      const { byId } = await mountEnv(t, deps);
      await settle(t, () => listTags(byId).join(",") === "Red");
      addViaButton(byId, "Starred");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      await flush(t);
      expect(execCalls.length).toBe(1);
      expect(listTags(byId)).toEqual(["Red"]);
      expect(errorText(byId)).not.toContain("unchanged");
      // no path landed: registry untouched (never asserted from a re-read)
      expect(starredAdded).toEqual([]);
      expect(starredRemoved).toEqual([]);
      // input clears only on success: the failed submit text survives
      expect(byId(TAG_INPUT_ID).value).toBe("Starred");
    } finally {
      t.renderer.destroy();
    }
  });

  test("failed Starred remove leaves tags + starred registry unchanged and shows the error", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({
        mdls: "(Red, Starred)",
        failFor: "Starred",
      });
      const { byId } = await mountEnv(t, deps);
      await settle(t, () => listTags(byId).join(",") === "Red,Starred");
      removeRow(byId, "Starred");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      await flush(t);
      expect(listTags(byId)).toEqual(["Red", "Starred"]);
      expect(errorText(byId)).not.toContain("unchanged");
      // no path landed: registry untouched (never asserted from a re-read)
      expect(starredAdded).toEqual([]);
      expect(starredRemoved).toEqual([]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("one failing target of several: landed path registers, failed path stays untouched", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved, execCalls } = mkDeps({ mdls: "(Red)", failFor: "/x/b.txt" });
      const { byId } = await mountEnv(t, deps, ["/x/a.txt", "/x/b.txt"]);
      await settle(t, () => listTags(byId).join(",") === "Red");
      addViaButton(byId, "Starred");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      // a.txt's exec landed (per-path result true), b.txt's threw: only the
      // landed path registers; the failed path's entry is left untouched,
      // regardless of what the lagging re-read says
      await settle(t, () => starredAdded.length === 1);
      await flush(t);
      expect(execCalls.length).toBe(2);
      expect(listTags(byId)).toEqual(["Red"]);
      expect(errorText(byId)).not.toContain("unchanged");
      expect(starredAdded).toEqual(["/x/a.txt"]);
      expect(starredRemoved).toEqual([]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("partial multi-path add failure re-reads disk truth (landed path shows, no false 'unchanged')", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({ mdls: "(Red)" });
      const fake = makeStatefulDisk(deps, { "/x/a.txt": ["Red"], "/x/b.txt": ["Red"] }, "/x/b.txt");
      const { byId } = await mountEnv(t, deps, ["/x/a.txt", "/x/b.txt"]);
      await settle(t, () => listTags(byId).join(",") === "Red");
      const readsBefore = fake.reads();
      addViaButton(byId, "Blue");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      // the write settled ALL paths: a.txt landed Blue on disk, b.txt threw.
      // The failure path must re-read (not serve the stale pre-write list).
      await settle(t, () => fake.reads() > readsBefore && listTags(byId).join(",") === "Blue,Red");
      await flush(t);
      expect(fake.disk.get("/x/a.txt")).toEqual(["Red", "Blue"]);
      expect(listTags(byId)).toEqual(["Blue", "Red"]);
      expect(errorText(byId)).not.toContain("unchanged");
      expect(byId(TAG_INPUT_ID).value).toBe("Blue"); // clear-on-success only
      expect(starredAdded).toEqual([]);
      expect(starredRemoved).toEqual([]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("partial multi-path remove failure re-reads and keeps the still-tagged path's tag", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps } = mkDeps({ mdls: "(Red, Blue)" });
      const fake = makeStatefulDisk(deps, { "/x/a.txt": ["Blue", "Red"], "/x/b.txt": ["Blue", "Red"] }, "/x/b.txt");
      const { byId } = await mountEnv(t, deps, ["/x/a.txt", "/x/b.txt"]);
      await settle(t, () => listTags(byId).join(",") === "Blue,Red");
      const readsBefore = fake.reads();
      removeRow(byId, "Blue");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      // a.txt lost Blue, b.txt kept it: the union re-read still shows Blue —
      // but the line must not claim "unchanged" (a.txt DID change on disk)
      await settle(t, () => fake.reads() > readsBefore);
      await flush(t);
      expect(fake.disk.get("/x/a.txt")).toEqual(["Red"]);
      expect(fake.disk.get("/x/b.txt")).toEqual(["Blue", "Red"]);
      expect(listTags(byId)).toEqual(["Blue", "Red"]);
      expect(errorText(byId)).not.toContain("unchanged");
    } finally {
      t.renderer.destroy();
    }
  });

  test("partial Starred add failure registers only the landed path", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({ mdls: "(Red)" });
      makeStatefulDisk(deps, { "/x/a.txt": ["Red"], "/x/b.txt": ["Red"] }, "/x/b.txt");
      const { byId } = await mountEnv(t, deps, ["/x/a.txt", "/x/b.txt"]);
      await settle(t, () => listTags(byId).join(",") === "Red");
      addViaButton(byId, "Starred");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      // a.txt landed Starred (per-path result true -> registry add); b.txt
      // threw (false -> registry entry untouched, never removed from a read)
      await settle(t, () => starredAdded.length === 1);
      await settle(t, () => listTags(byId).join(",") === "Red,Starred");
      await flush(t);
      expect(starredAdded).toEqual(["/x/a.txt"]);
      expect(starredRemoved).toEqual([]);
      expect(listTags(byId)).toEqual(["Red", "Starred"]);
      expect(errorText(byId)).not.toContain("unchanged");
    } finally {
      t.renderer.destroy();
    }
  });

  test("partial Starred add: landed path registers even when mdls lags (no resync unregister)", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({ mdls: "(Red)" });
      (deps as any).write = async () => [true, false];
      const { byId } = await mountEnv(t, deps, ["/x/a.txt", "/x/b.txt"]);
      await settle(t, () => listTags(byId).join(",") === "Red");
      addViaButton(byId, "Starred");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      await settle(t, () => starredAdded.length === 1);
      await flush(t);
      expect(starredAdded).toEqual(["/x/a.txt"]);
      expect(starredRemoved).toEqual([]);
      expect(errorText(byId)).not.toContain("unchanged");
      expect(listTags(byId)).toEqual(["Red"]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("partial Starred remove: landed path unregisters even when mdls lags (no resync re-add)", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({ mdls: "(Red, Starred)" });
      (deps as any).write = async () => [true, false];
      const { byId } = await mountEnv(t, deps, ["/x/a.txt", "/x/b.txt"]);
      await settle(t, () => listTags(byId).join(",") === "Red,Starred");
      removeRow(byId, "Starred");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      await settle(t, () => starredRemoved.length === 1);
      await flush(t);
      expect(starredRemoved).toEqual(["/x/a.txt"]);
      expect(starredAdded).toEqual([]);
      expect(errorText(byId)).not.toContain("unchanged");
      expect(listTags(byId)).toEqual(["Red", "Starred"]);
    } finally {
      t.renderer.destroy();
    }
  });
  test("successful Starred add updates tags + starred registry and clears the error", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({ mdls: "(Red)" });
      const { byId } = await mountEnv(t, deps);
      await settle(t, () => listTags(byId).join(",") === "Red");
      addViaButton(byId, "Starred");
      await settle(t, () => starredAdded.length === 1 && listTags(byId).includes("Starred"));
      await flush(t);
      expect(starredAdded).toEqual(["/x/a.txt"]);
      expect(starredRemoved).toEqual([]);
      expect(listTags(byId)).toEqual(["Red", "Starred"]);
      expect(errorText(byId).trim()).toBe("");
      expect(byId(TAG_INPUT_ID).value).toBe("");
    } finally {
      t.renderer.destroy();
    }
  });

  test("successful Starred remove updates tags + starred registry", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({ mdls: "(Red, Starred)" });
      const { byId } = await mountEnv(t, deps);
      await settle(t, () => listTags(byId).join(",") === "Red,Starred");
      removeRow(byId, "Starred");
      await settle(t, () => starredRemoved.length === 1 && listTags(byId).join(",") === "Red");
      await flush(t);
      expect(starredRemoved).toEqual(["/x/a.txt"]);
      expect(starredAdded).toEqual([]);
      expect(listTags(byId)).toEqual(["Red"]);
      expect(errorText(byId).trim()).toBe("");
    } finally {
      t.renderer.destroy();
    }
  });

  test("Starred add lands but registry write fails: error surfaces, tag list keeps the landed tag", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({ mdls: "(Red)" });
      const fake = makeStatefulDisk(deps, { "/x/a.txt": ["Red"] }, "/never-fails");
      const attempted: string[] = [];
      deps.starredAdd = async (p) => {
        attempted.push(p);
        return false;
      };
      const { byId } = await mountEnv(t, deps);
      await settle(t, () => listTags(byId).join(",") === "Red");
      const readsBefore = fake.reads();
      addViaButton(byId, "Starred");
      await settle(t, () => errorText(byId).includes("Starred list write failed"));
      await settle(t, () => fake.reads() > readsBefore && listTags(byId).join(",") === "Red,Starred");
      await flush(t);
      expect(attempted).toEqual(["/x/a.txt"]);
      expect(starredAdded).toEqual([]);
      expect(starredRemoved).toEqual([]);
      expect(listTags(byId)).toEqual(["Red", "Starred"]);
      expect(errorText(byId)).toContain("Starred list write failed");
      // the Finder tag DID land, so clearing the submitted input is honest
      expect(byId(TAG_INPUT_ID).value).toBe("");
    } finally {
      t.renderer.destroy();
    }
  });

  test("Starred remove lands but registry write fails: error surfaces, tag list keeps the landed removal", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded } = mkDeps({ mdls: "(Red, Starred)" });
      const attempted: string[] = [];
      deps.starredRemove = async (p) => {
        attempted.push(p);
        return false;
      };
      const { byId } = await mountEnv(t, deps);
      await settle(t, () => listTags(byId).join(",") === "Red,Starred");
      removeRow(byId, "Starred");
      await settle(t, () => errorText(byId).includes("Starred list write failed"));
      await flush(t);
      expect(attempted).toEqual(["/x/a.txt"]);
      expect(starredAdded).toEqual([]);
      expect(listTags(byId)).toEqual(["Red"]);
      expect(errorText(byId)).toContain("Starred list write failed");
    } finally {
      t.renderer.destroy();
    }
  });

  test("partial Starred add with registry failure on the landed path surfaces both errors", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredRemoved } = mkDeps({ mdls: "(Red)" });
      const fake = makeStatefulDisk(deps, { "/x/a.txt": ["Red"], "/x/b.txt": ["Red"] }, "/x/b.txt");
      const attempted: string[] = [];
      deps.starredAdd = async (p) => {
        attempted.push(p);
        return false;
      };
      const { byId } = await mountEnv(t, deps, ["/x/a.txt", "/x/b.txt"]);
      await settle(t, () => listTags(byId).join(",") === "Red");
      const readsBefore = fake.reads();
      addViaButton(byId, "Starred");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      await settle(t, () => errorText(byId).includes("Starred list write failed"));
      await settle(t, () => fake.reads() > readsBefore && listTags(byId).join(",") === "Red,Starred");
      await flush(t);
      // registry move attempted only for the landed path, never the failed one
      expect(attempted).toEqual(["/x/a.txt"]);
      expect(starredRemoved).toEqual([]);
      expect(listTags(byId)).toEqual(["Red", "Starred"]);
      expect(errorText(byId)).toContain("tag write failed \u2014 see refreshed list");
      expect(errorText(byId)).toContain("Starred list write failed");
      expect(byId(TAG_INPUT_ID).value).toBe("Starred"); // clear-on-success only
    } finally {
      t.renderer.destroy();
    }
  });

  test("missing CLI keeps the no-op text and changes nothing", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved, execCalls } = mkDeps({ mdls: "(Red)", whichNull: true });
      const { panel, byId } = await mountEnv(t, deps);
      await settle(t, () => listTags(byId).join(",") === "Red");
      expect(collectText(panel).join("\n")).toContain("tag CLI not installed (brew install tag) — edits are disabled");
      addViaButton(byId, "Blue");
      removeRow(byId, "Red");
      await flush(t);
      expect(listTags(byId)).toEqual(["Red"]);
      expect(execCalls).toEqual([]);
      expect(starredAdded).toEqual([]);
      expect(starredRemoved).toEqual([]);
      expect(errorText(byId).trim()).toBe("");
    } finally {
      t.renderer.destroy();
    }
  });

  test("delayed initial read resolving after an add keeps the added tag", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps } = mkDeps({ mdls: "(Red)" });
      let releaseInitial: () => void = () => {};
      const initialGate = new Promise<void>((resolve) => {
        releaseInitial = resolve;
      });
      let readCount = 0;
      deps.run = async () => {
        readCount++;
        if (readCount === 1) {
          await initialGate;
          return { stdout: "(Red)" };
        }
        return { stdout: "(Red, Blue)" };
      };
      const { byId } = await mountEnv(t, deps);
      await flush(t, 3);
      addViaButton(byId, "Blue");
      await settle(t, () => listTags(byId).includes("Blue"));
      await flush(t);
      releaseInitial();
      await flush(t, 10);
      expect(listTags(byId)).toEqual(["Blue", "Red"]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("stale completion from a previous mount does not write into the new host", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps: oldDeps } = mkDeps({ mdls: "(Red)" });
      let releaseOld: () => void = () => {};
      const oldGate = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
      let readCount = 0;
      oldDeps.run = async () => {
        readCount++;
        if (readCount === 1) await oldGate;
        return { stdout: "(Red)" };
      };
      const { panel, byId, ctx } = await mountEnv(t, oldDeps);
      await flush(t, 3);
      // simulate the props repaint closing + reopening the dialog: the old
      // section's nodes are destroyed and a fresh mount takes the panel
      destroyChildren(panel);
      const { deps: newDeps } = mkDeps({ mdls: "(Green)" });
      mountTagsSection(ctx, panel as unknown as NodeLike, ["/x/a.txt"], newDeps);
      await settle(t, () => listTags(byId).join(",") === "Green");
      releaseOld();
      await flush(t, 10);
      expect(listTags(byId)).toEqual(["Green"]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("stale post-write sync resolving after a newer sync does not regress the list", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps } = mkDeps({ mdls: "(Red)" });
      // every mdls read is a deferred the test releases by hand, in start
      // order: initial, then one sync per landed write
      const resolvers: Array<(v: { stdout: string }) => void> = [];
      deps.run = () =>
        new Promise<{ stdout: string }>((resolve) => {
          resolvers.push(resolve);
        });
      const { byId } = await mountEnv(t, deps);
      await flush(t, 3);
      resolvers[0]!({ stdout: "(Red)" });
      await settle(t, () => listTags(byId).join(",") === "Red");
      addViaButton(byId, "Blue");
      await settle(t, () => listTags(byId).includes("Blue") && resolvers.length >= 2);
      addViaButton(byId, "Green");
      await settle(t, () => listTags(byId).includes("Green") && resolvers.length >= 3);
      // the newer sync lands first and applies
      resolvers[2]!({ stdout: "(Red, Blue, Green)" });
      await flush(t, 10);
      expect(listTags(byId)).toEqual(["Blue", "Green", "Red"]);
      // the older sync lands late with a superseded snapshot (Old was since
      // removed): it must drop instead of regressing the applied list
      resolvers[1]!({ stdout: "(Red, Blue, Green, Old)" });
      await flush(t, 10);
      expect(listTags(byId)).toEqual(["Blue", "Green", "Red"]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("failed re-read after a failed write leaves tags and the starred registry untouched", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({ mdls: "(Red)", failFor: "Starred" });
      let failReads = false;
      let reads = 0;
      deps.run = async () => {
        reads++;
        await new Promise((r) => setTimeout(r, 5));
        if (failReads) throw new Error("mdls failed");
        return { stdout: "(Red)" };
      };
      const { byId } = await mountEnv(t, deps);
      await settle(t, () => listTags(byId).join(",") === "Red");
      failReads = true;
      addViaButton(byId, "Starred");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      // the failure list re-read has run and failed (no registry resync read)
      await settle(t, () => reads >= 2);
      await new Promise((r) => setTimeout(r, 50));
      await flush(t);
      // a failed read is not empty truth: the registry keeps its state and
      // the displayed list keeps the last good tags
      expect(starredAdded).toEqual([]);
      expect(starredRemoved).toEqual([]);
      expect(listTags(byId)).toEqual(["Red"]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("failed Starred write never moves the registry from a re-read; list still unions successes", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps, starredAdded, starredRemoved } = mkDeps({ mdls: "(Red)", failFor: "Starred" });
      let phase2 = false;
      deps.run = async (_bin, args) => {
        await new Promise((r) => setTimeout(r, 5));
        if (!phase2) return { stdout: "(Red)" };
        const p = args[args.length - 1];
        if (p === "/x/b.txt") throw new Error("mdls failed");
        return { stdout: "(Red, Starred)" };
      };
      const { byId } = await mountEnv(t, deps, ["/x/a.txt", "/x/b.txt"]);
      await settle(t, () => listTags(byId).join(",") === "Red");
      phase2 = true;
      addViaButton(byId, "Starred");
      await settle(t, () => errorText(byId).includes("tag write failed"));
      // both execs failed (per-path [false, false]): the registry stays
      // untouched even though a.txt's re-read shows Starred — registry
      // truth comes from landed results, never from mdls
      await settle(t, () => listTags(byId).join(",") === "Red,Starred");
      await new Promise((r) => setTimeout(r, 50));
      await flush(t);
      expect(starredAdded).toEqual([]);
      expect(starredRemoved).toEqual([]);
      expect(listTags(byId)).toEqual(["Red", "Starred"]);
    } finally {
      t.renderer.destroy();
    }
  });

  test("a draft typed during the tag write survives; an unchanged submit still clears", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const { deps } = mkDeps({ mdls: "(Red)" });
      let releaseWrite: () => void = () => {};
      const writeGate = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      deps.exec = async () => {
        await writeGate;
      };
      const { byId } = await mountEnv(t, deps);
      await settle(t, () => listTags(byId).join(",") === "Red");
      addViaButton(byId, "Blue");
      // the user keeps typing the next tag while the tag CLI write is in flight
      byId(TAG_INPUT_ID).value = "Green next";
      releaseWrite();
      await settle(t, () => listTags(byId).includes("Blue"));
      await flush(t);
      expect(listTags(byId)).toContain("Blue");
      expect(byId(TAG_INPUT_ID).value).toBe("Green next");
      // submitting that draft unchanged (write gate already open) clears it
      addViaButton(byId, "Green next");
      await settle(t, () => listTags(byId).includes("Green next"));
      await flush(t);
      expect(byId(TAG_INPUT_ID).value).toBe("");
    } finally {
      t.renderer.destroy();
    }
  });
});
