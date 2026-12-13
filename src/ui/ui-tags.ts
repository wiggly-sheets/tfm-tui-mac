import { Box, Input, type KeyEvent, type MouseEvent, Text } from "@opentui/core";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { destroyChildren } from "../lib/uiutil";
import { applySurface, btnSurface, rowSurface, type UiStyle } from "./style";
import type { Theme } from "../config/config";
import {
  isDarwin,
  mergeTagChange,
  readFinderTags,
  tagAddArgs,
  tagRemoveArgs,
  writeFinderTagsPerPath,
} from "../fs/darwin";
import { starredRegistryAdd, starredRegistryRemove } from "../fs/recent";
import { hoverEvents } from "./ui-slots";
import type { MaybeNode, NodeLike } from "../lib/node-like";
import type { PointerStyle } from "../lib/pointer";

// --- Finder tag section of the Properties dialog (macOS only): current tags
// read async via mdls (never blocks render), add/remove written through the
// `tag` CLI. The tag field is an inline Input — the reusable prompt overlay
// would tear the dialog down, because floats' modal policy closes props when
// another modal opens. Linux mounts nothing (Finder tags are darwin-only). ---

const execFileP = promisify(execFile);

// reserves the error row's height while empty (same trick as ui-bulk-rename)
const EMPTY_TAG_ERROR = "\u00A0";

// Mount generation shared across mounts: only the latest Properties
// dialog's tag section may write UI. A completion captured by an earlier
// mount (the dialog closed and reopened, e.g. a theme repaint) must not
// write into the rebuilt dialog's live host, which byId resolves to the
// NEW mount's nodes.
let activeTagsMount = 0;

export const TAG_LIST_ID = "tfm-props-tags-list";
export const TAG_INPUT_ID = "tfm-props-tags-input";
export const TAG_ADD_ID = "tfm-props-tags-add";
export const TAG_ERROR_ID = "tfm-props-tags-error";

// injectable seams for the tag write/read + starred registry, so tests pin
// failure honesty headless (no real `tag` CLI, no real starred.list writes).
// Production callers pass nothing and get the live defaults.
export type TagsDeps = {
  which?: (bin: string) => string | null;
  exec?: (bin: string, args: string[]) => Promise<unknown>;
  run?: (bin: string, args: string[]) => Promise<{ stdout?: unknown }>;
  platform?: string;
  starredAdd?: (p: string) => Promise<boolean>;
  starredRemove?: (p: string) => Promise<boolean>;
  // per-path write seam: one landed flag per argv, aligned with paths.
  // Absent = writeFinderTagsPerPath over which/exec above.
  write?: (argvs: string[][]) => Promise<boolean[]>;
};

export type TagsCtx = {
  byId(id: string): MaybeNode;
  setOnId(id: string, fn: (n: NodeLike) => void): void;
  colors(): Theme;
  uiStyle(): UiStyle;
  setPointer(style: PointerStyle): void;
};

// one section per open Properties dialog; `paths` is the selection the edits
// apply to (single file or the whole multi-selection).
export const mountTagsSection = (ctx: TagsCtx, panel: NodeLike, paths: string[], deps: TagsDeps = {}): void => {
  const which = deps.which ?? ((bin: string) => Bun.which(bin));
  // NO .catch(() => {}) here: a rejected exec must reach the per-path write so
  // a failed write reports failure instead of a false success.
  const exec = deps.exec ?? ((bin: string, args: string[]) => execFileP(bin, args, { timeout: 10_000 }));
  const run = deps.run ?? ((bin: string, args: string[]) => execFileP(bin, args, { timeout: 10_000 }));
  const starredAdd = deps.starredAdd ?? starredRegistryAdd;
  const starredRemove = deps.starredRemove ?? starredRegistryRemove;
  if (!isDarwin(deps.platform) || !paths.length) return;
  const mountGen = ++activeTagsMount;
  const isLive = (): boolean => mountGen === activeTagsMount;
  const colors = ctx.colors();

  const read = (p: string): Promise<string[] | null> => readFinderTags({ run, platform: deps.platform }, p);
  const write = (argvs: string[][]): Promise<boolean[]> =>
    deps.write ? deps.write(argvs) : writeFinderTagsPerPath({ which, exec, platform: deps.platform }, argvs);

  // Awaited registry moves: false when any move reports failure (or
  // rejects), so a landed Finder tag never silently diverges from the
  // Starred list. An empty target set is vacuously fine.
  const moveStarred = async (fn: (p: string) => Promise<boolean>, targets: string[]): Promise<boolean> => {
    const results = await Promise.all(
      targets.map(async (p) => {
        try {
          return (await fn(p)) !== false;
        } catch {
          return false;
        }
      }),
    );
    return results.every(Boolean);
  };

  // union across the selection; a single file is just its own tags
  let tags: string[] = [];

  // Successful intended edits not yet reflected by an applied read, in
  // order. Async reads merge this (the live array at completion time) so
  // a tag typed before the initial read resolves keeps its row, and a
  // removal stays removed.
  const intended: Array<{ op: "add" | "remove"; tag: string }> = [];
  // Read generation: each read (initial, post-write syncs) takes the next
  // number when it STARTS. A completion older than an already-applied
  // read is stale and drops, so a slow initial read cannot regress a
  // list a newer sync already corrected.
  let readSeq = 0;
  let appliedReadGen = 0;

  panel.add(Box({ width: "100%", height: 1, paddingLeft: 1 }, Text({ content: " tags", fg: colors.sidebarFgMuted })));
  // without the CLI the binary-plist attribute can't be written at all (see
  // writeFinderTags) — say so instead of letting edits no-op silently
  if (!which("tag")) {
    panel.add(
      Text({
        content: " tag CLI not installed (brew install tag) — edits are disabled",
        fg: colors.sidebarFgMuted,
      }),
    );
  }
  const list = Box({ id: TAG_LIST_ID, width: "100%", flexDirection: "column" });
  panel.add(list);

  // write-failure surface: populated only when a `tag` CLI exec fails, so a
  // diverged edit is visible instead of silently claimed as written
  const errorNode = Text({ id: TAG_ERROR_ID, content: EMPTY_TAG_ERROR, fg: colors.ansi1 });
  panel.add(errorNode);
  const setError = (msg: string): void => {
    if (!isLive()) return;
    try {
      // live node via byId (same unmaterialized-handle trap as renderList)
      const el = ctx.byId(TAG_ERROR_ID) ?? (errorNode as unknown as NodeLike);
      if (!el.isDestroyed) el.content = msg || EMPTY_TAG_ERROR;
    } catch {}
  };

  const renderList = (): void => {
    if (!isLive()) return;
    // add rows to the LIVE list node (byId), not the creation-time handle:
    // an unmaterialized handle records adds as pending calls that never
    // replay, and its isDestroyed reads as a truthy method. The async mdls
    // read may land after the dialog closed — a reaped node would throw on add
    const host = ctx.byId(TAG_LIST_ID) ?? list;
    if (host.isDestroyed) return;
    destroyChildren(host);
    tags.forEach((tag, i) => {
      const rowId = `tfm-props-tag-${i}`;
      host.add(
        Box(
          {
            id: rowId,
            width: "100%",
            height: 1,
            paddingLeft: 1,
            paddingRight: 1,
            ...rowSurface(ctx.uiStyle(), colors, "rest"),
            onMouseDown: (ev: MouseEvent) => {
              try {
                ev.stopPropagation?.();
              } catch {}
              void removeTag(tag);
            },
            ...hoverEvents(
              (on) =>
                ctx.setOnId(rowId, (n) =>
                  applySurface(n, on ? { backgroundColor: colors.hoverBg } : rowSurface(ctx.uiStyle(), colors, "rest")),
                ),
              ctx.setPointer,
            ),
          },
          Text({ content: ` ${tag}`, fg: colors.white }),
          Box({ flexGrow: 1 }),
          Text({ content: "× ", fg: colors.sidebarFgMuted }),
        ),
      );
    });
  };

  // One mdls read applying through the generation guard: drops when
  // this mount was superseded (dialog reopened) or when a newer read
  // already applied. The fresh disk union merges every intended edit
  // still pending, so the displayed list is accurate even when Spotlight
  // lags the index; the optimistic update stays the immediate feedback.
  const startRead = (): void => {
    const gen = ++readSeq;
    void Promise.all(paths.map(read)).then((lists) => {
      if (!isLive() || gen < appliedReadGen) return;
      appliedReadGen = gen;
      // a failed read (null) contributes nothing; when EVERY read failed
      // the displayed list keeps its last good tags instead of emptying
      const liveLists = lists.filter((l): l is string[] => l !== null);
      if (!liveLists.length) return;
      const seen = new Set<string>();
      for (const l of liveLists) for (const t of l) seen.add(t);
      // prune intended edits this fresh read already reflects (Spotlight
      // caught up); lagging ones stay pending for the next read
      for (let i = intended.length - 1; i >= 0; i--) {
        const c = intended[i];
        if (c && (c.op === "add" ? seen.has(c.tag) : !seen.has(c.tag))) intended.splice(i, 1);
      }
      tags = mergeTagChange([...seen], intended);
      renderList();
    });
  };

  const syncAfterWrite = (): void => startRead();

  const removeTag = async (tag: string): Promise<void> => {
    // CLI absent: the static text above already says edits are disabled, so
    // neither the optimistic list nor the mdls merge may claim the removal
    if (!which("tag")) {
      renderList();
      return;
    }
    // a fully landed write moves the list/registry optimistically below.
    // A FAILED write may still have partially landed (the write settles
    // every path), so on failure: no intended push — the Starred registry
    // moves only for landed paths (below) — re-read disk truth
    // (syncAfterWrite) and say the list was refreshed, never "unchanged".
    const results = await write(paths.map((p) => tagRemoveArgs(tag, p)));
    // a superseded mount must not touch the rebuilt dialog (list, error,
    // starred registry) — its write already landed on disk, but the new
    // mount reads disk for itself
    if (!isLive()) return;
    if (!results.every(Boolean)) {
      // Registry moves ONLY from per-path landed results: mdls lags the
      // index after a tag write, so a re-read can miss a landed Starred
      // change and must never unregister/re-add from it. Failed paths
      // keep their registry entry untouched. Awaited so a failed registry
      // move surfaces alongside the write error instead of silently
      // diverging; a superseded mount touches nothing after the await.
      const landedPaths = tag === "Starred" ? paths.filter((_, i) => results[i]) : [];
      const registryOk = await moveStarred(starredRemove, landedPaths);
      if (!isLive()) return;
      setError(
        registryOk
          ? ` tag write failed \u2014 see refreshed list`
          : ` tag write failed \u2014 see refreshed list; Starred list write failed`,
      );
      syncAfterWrite();
      return;
    }
    // the starred registry IS the Starred Finder tag on macOS (see
    // syncStarTag): removing the tag must also leave the Starred view.
    // Awaited before the paint is final: the Finder tag landed either
    // way, so a registry failure keeps the removal but says so plainly.
    const registryOk = tag === "Starred" ? await moveStarred(starredRemove, paths) : true;
    if (!isLive()) return;
    setError(registryOk ? "" : ` tag removed \u2014 Starred list write failed`);
    intended.push({ op: "remove", tag });
    tags = tags.filter((t) => t !== tag);
    renderList();
    syncAfterWrite();
  };

  const addTag = async (raw: string): Promise<void> => {
    const tag = raw.trim();
    if (!tag) return;
    if (!which("tag")) {
      renderList();
      return;
    }
    const results = await write(paths.map((p) => tagAddArgs(tag, p)));
    if (!isLive()) return;
    if (!results.every(Boolean)) {
      // partial landing possible (see removeTag): refresh from disk truth,
      // never claim the tag is unchanged; awaited registry moves for the
      // landed paths only, with a failed move added to the same error
      const landedPaths = tag === "Starred" ? paths.filter((_, i) => results[i]) : [];
      const registryOk = await moveStarred(starredAdd, landedPaths);
      if (!isLive()) return;
      setError(
        registryOk
          ? ` tag write failed \u2014 see refreshed list`
          : ` tag write failed \u2014 see refreshed list; Starred list write failed`,
      );
      syncAfterWrite();
      return;
    }
    // Awaited before the success paint is final: the Finder tag landed
    // either way, so a registry failure keeps the tag but says so plainly
    // instead of painting a silent success over a diverged Starred list.
    const registryOk = tag === "Starred" ? await moveStarred(starredAdd, paths) : true;
    if (!isLive()) return;
    setError(registryOk ? "" : ` tag saved \u2014 Starred list write failed`);
    intended.push({ op: "add", tag });
    if (!tags.includes(tag)) tags = [...tags, tag].sort((a, b) => a.localeCompare(b));
    try {
      const input = ctx.byId(TAG_INPUT_ID);
      // clear only the submitted text: a draft typed while the tag CLI write
      // was in flight must survive the success path
      if (input && String(input.value ?? "").trim() === tag) input.value = "";
    } catch {}
    renderList();
    syncAfterWrite();
  };

  const inputEl = Input({
    id: TAG_INPUT_ID,
    width: 30,
    placeholder: "Add tag…",
    backgroundColor: colors.accentBg,
    focusedBackgroundColor: colors.accentBg,
    textColor: colors.white,
  });
  const inputNode = inputEl as unknown as NodeLike;
  // Enter adds while the field is focused — intercept at the source, else the
  // router sees the keypress and closes the dialog (same lesson as ui-goto).
  const prevKey = inputNode.handleKeyPress?.bind(inputNode);
  inputNode.handleKeyPress = (key: KeyEvent) => {
    if (key?.name === "return") {
      void addTag(String(ctx.byId(TAG_INPUT_ID)?.value ?? ""));
      return true;
    }
    return prevKey ? prevKey(key) : false;
  };

  const addBtn = Box(
    {
      id: TAG_ADD_ID,
      height: 1,
      paddingLeft: 1,
      paddingRight: 1,
      ...btnSurface(ctx.uiStyle(), colors, false, colors.sidebarBg),
      onMouseDown: (ev: MouseEvent) => {
        try {
          ev.stopPropagation?.();
        } catch {}
        void addTag(String(ctx.byId(TAG_INPUT_ID)?.value ?? ""));
      },
      ...hoverEvents(
        (on) =>
          ctx.setOnId(TAG_ADD_ID, (n) => applySurface(n, btnSurface(ctx.uiStyle(), colors, on, colors.sidebarBg))),
        ctx.setPointer,
      ),
    },
    Text({ content: "Add", fg: colors.accent }),
  );
  panel.add(
    Box(
      { width: "100%", height: 1, flexDirection: "row", alignItems: "center", paddingLeft: 1, columnGap: 1 },
      inputEl,
      addBtn,
    ),
  );

  renderList();
  startRead();
};
