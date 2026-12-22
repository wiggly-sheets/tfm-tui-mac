// --- Menu entry builders: what the file / sidebar / empty-area context
// menus contain, as a factory with injected action callbacks (same seam as
// grid-input.ts). The floating menu widget itself lives in ./ui-menu. ---

import { fsErrText, trashFilesDir } from "../fs/fsutil";
import { setBookmarked, loadSystemPlaces, type Place, type SystemPlaces } from "../fs/places";
import { isAppBundle, isDarwin } from "../fs/darwin";
import { RECENT_URI, STARRED_URI, isArchiveUri, isVirtualUri } from "../fs/uri";
import type { CompressionFormat } from "../fs/archive";
import type { ListEntry } from "./ui-menu";
import type { ClipItem } from "../lib/file-op-types";
import type { GridTileRef } from "../input/grid-input";
import type { LoadedPlugin, PluginFileMenuEntry } from "../plugins/plugin-api";
import { invokeIsolated } from "../lib/uiutil";
import type { SortMode } from "../lib/sort";
import type { NotifyLevel } from "../lib/notify-level";

export type MenuEntriesCtx = {
  closeFileMenu(): void;
  navigate(dir: string): void;
  newTab(dir: string): void;
  // open a folder in the inactive pane (enables dual-pane when off)
  openInOtherPane(dir: string): void;
  // open a file with a chosen application (the pick overlay lists handlers)
  openWith(path: string): void;
  // Optional snapshot from a just-finished loadSystemPlaces() (see ui-chrome)
  renderAll(sys?: SystemPlaces): void;
  renderGrid(): void | Promise<void>;
  openTerminalHere(dir?: string): void;
  // network locations (gvfs): no-arg opens the "Connect to Server…" prompt,
  // a URI arg connects straight to a saved connection; disconnect takes the
  // active mount's local path plus its known URI (darwin has no gvfs dir name
  // to decode, so the row's networkUri is the only reliable source)
  connectServer(raw?: string): void;
  disconnectServer(path: string, uri?: string): void;
  // clipboard is a mutable let in ./fileops — read live, never captured
  clipboard(): { mode: "copy" | "cut"; items: ClipItem[] } | null;
  pasteSmart(dest: string): void;
  confirmEmptyTrash(): void;
  confirmDeleteForever(paths: string[]): void;
  ejectDevice(device: string): void;
  mountDevice(device: string): void;
  inTrashView(): boolean;
  // structural view of the tile refs — full TileRefs satisfies it
  tileRefs: Map<string, GridTileRef>;
  selPaths(): ClipItem[];
  openFileDefault(p: string): void;
  // reveal in the OS file manager: Finder select on macOS, parent folder on
  // Linux.
  reveal(p: string): void;
  // executable launches (the Run prompt's actions, shared with double-click)
  isExecutable(path: string): boolean;
  runExecutable(path: string): void;
  runExecutableInTerminal(path: string): void;
  setClipboard(mode: "copy" | "cut", items: ClipItem[]): void;
  duplicate(paths: string[]): void;
  startInlineRename(key: string): void;
  startInlineCreate(kind: "file" | "folder"): void;
  startBulkRename(paths: string[]): void;
  trashPaths(paths: string[]): Promise<void>;
  restoreFromTrash(paths: string[]): Promise<void>;
  openProperties(p: string | string[]): void;
  selectAll(): void;
  cwd(): string;
  // archive ops + host-gated availability (src/fs/archive via the wiring).
  // canExtract decides the per-target entry; compressTo opens the floating
  // format picker; compressionFormats only gates whether the row shows at all.
  canExtract(p: string): boolean;
  extractArchive(files: string[], destDir: string): void;
  compressionFormats(): CompressionFormat[];
  compressTo(paths: string[]): void;
  // state is a stable object ref — mutated in place by pick()
  sortState: { sortBy: SortMode; sortAsc: boolean };
  // installed plugins (loader aggregates them; an empty list = no plugin section).
  // fileMenu builders run with the selection-aware paths at menu-build time.
  plugins(): LoadedPlugin[];
  // toast sink for failures with no other surface (bookmark removal);
  // optional so existing wirings still satisfy the type — without it the
  // catch below still re-renders the sidebar to reality, just silently
  notify?(msg: string, title?: string, level?: NotifyLevel): void;
  // runtime isolation: a throwing plugin run() must never break the menu's
  // close path — reported once per invocation, menu stays intact.
  onPluginError(pluginName: string, err: unknown): void;
};

// "Paste" / "Paste 3 items" — shared by sidebar, file menu and empty-area menu
export const pasteLabel = (n: number, into = ""): string =>
  n > 0 ? `Paste ${n} item${n === 1 ? "" : "s"}${into}` : `Paste${into}`;

export const makeMenuEntries = (ctx: MenuEntriesCtx) => {
  const trashFiles = (): string => trashFilesDir();

  // every entry closes the menu first, then runs its action (order: dialogs/
  // navigation must not fight the still-open menu)
  const act = <T>(fn: () => T): T => {
    ctx.closeFileMenu();
    return fn();
  };

  // plugin menu sections: one entry list per installed plugin. A throwing
  // builder or a malformed entry drops that plugin's section — never the menu
  // (a throw after the panel started building would leave it half-rendered).
  // A throwing run() still closes the menu first, then reports via
  // onPluginError — the menu's close path never breaks.
  const toListEntries = (
    pluginName: string,
    items: PluginFileMenuEntry[] | null | undefined,
    paths: string[],
  ): ListEntry[] => {
    const out: ListEntry[] = [];
    for (const e of items ?? []) {
      if (!e || typeof e.label !== "string" || typeof e.run !== "function") continue;
      const run = e.run;
      const hint = typeof e.hint === "string" ? e.hint : undefined;
      out.push({
        label: e.label,
        ...(hint ? { hint } : {}),
        action: () =>
          act(() => {
            // invokeIsolated: plugin run() may be async (typed sync) — sync
            // try/catch alone would leave rejections unhandled and unreported.
            invokeIsolated(
              () => run(paths),
              (err) => ctx.onPluginError(pluginName, err),
            );
          }),
      });
    }
    return out;
  };

  const pluginSection = (
    entries: ListEntry[],
    build: (p: LoadedPlugin) => PluginFileMenuEntry[] | null | undefined,
    paths: string[],
  ): ListEntry[] => {
    const extra: ListEntry[] = [];
    for (const p of ctx.plugins()) {
      try {
        extra.push(...toListEntries(p.name, build(p), paths));
      } catch {}
    }
    return extra.length ? [...entries, { sep: true, label: "", action: () => {} }, ...extra] : entries;
  };

  const selectAllEntry = (): ListEntry => ({
    icon: "select-all",
    label: "Select all",
    action: () => act(() => ctx.selectAll()),
  });

  const sidebarEntriesFor = (place: Place, _x: number, _y: number): ListEntry[] => {
    const target = place.scheme === "recent" ? RECENT_URI : place.scheme === "starred" ? STARRED_URI : place.path;
    const entries: ListEntry[] = [];
    if (target) {
      // the parent row opens directly; the flyout holds the variants
      const openSub: ListEntry[] = [
        {
          icon: "plus",
          label: "Open in New Tab",
          action: () => act(() => ctx.newTab(target)),
        },
        {
          icon: "border-vertical",
          label: "Open in New Pane",
          action: () => act(() => ctx.openInOtherPane(target)),
        },
      ];
      // terminal needs a real fs dir: virtual URIs are not shell cwds
      // (openTerminalHere only falls back to home on its no-arg path)
      if (!place.scheme) {
        openSub.push({
          icon: "terminal",
          label: "Open Terminal Here",
          action: () => act(() => ctx.openTerminalHere(target)),
        });
      }
      entries.push({
        icon: "folder",
        label: "Open",
        action: () => act(() => ctx.navigate(target)),
        submenu: openSub,
      });
      // paste into real places (not virtual views, not the trash)
      if (!place.scheme && target !== trashFiles()) {
        entries.push({
          icon: "content-paste",
          label: pasteLabel(ctx.clipboard()?.items.length ?? 0),
          action: () => act(() => ctx.pasteSmart(target)),
        });
      }
      if (target === trashFiles()) {
        entries.push({
          icon: "trash-can",
          label: "Empty Trash",
          action: () => act(() => ctx.confirmEmptyTrash()),
        });
      } else if (place.bookmarked) {
        entries.push({
          icon: "bookmark",
          label: "Remove bookmark",
          action: () =>
            act(() => {
              void setBookmarked(target, false)
                .then(() => loadSystemPlaces())
                .then((sys) => ctx.renderAll(sys))
                .catch((err) => {
                  ctx.notify?.(`Remove bookmark failed (${fsErrText(err)})`, "bookmark", "error");
                  ctx.renderAll();
                });
            }),
        });
      }
    }
    // capture the optional fields once: the rows' action closures read them
    // long after the guard, where narrowing no longer applies
    const device = place.device;
    const mountDevice = place.mountDevice;
    if (place.ejectable && device) {
      entries.push({
        icon: "eject",
        label: "Eject",
        action: () => act(() => ctx.ejectDevice(device)),
      });
    }
    if (!target && mountDevice) {
      entries.push({
        icon: "usb",
        label: "Mount",
        action: () => act(() => ctx.mountDevice(mountDevice)),
      });
    }
    // network locations: active mounts can disconnect, unmounted saved
    // connections connect, and the pseudo-row opens the prompt
    if (place.action === "connect") {
      entries.push({
        icon: "network",
        label: "Connect to Server…",
        action: () => act(() => ctx.connectServer()),
      });
    } else if (place.network && place.path) {
      const mountPath = place.path;
      // the fresh mount table is the fallback; the row usually has the URI
      const mountUri = place.networkUri;
      entries.push({
        icon: "network",
        label: "Disconnect",
        action: () => act(() => ctx.disconnectServer(mountPath, mountUri)),
      });
    } else if (place.network && place.networkUri) {
      const networkUri = place.networkUri;
      entries.push({
        icon: "network",
        label: "Connect",
        action: () => act(() => ctx.connectServer(networkUri)),
      });
    }
    return pluginSection(
      entries,
      (p) => p.sidebarMenu?.({ path: place.path, scheme: place.scheme }),
      place.path ? [place.path] : [],
    );
  };

  const fileEntriesFor = (
    targetPath: string,
    isDir: boolean,
    _x: number,
    _y: number,
    platform: string = process.platform,
  ): ListEntry[] => {
    const entries: ListEntry[] = [];
    // Nautilus trash semantics: Restore / Open / delete-for-real; no rename,
    // clipboard ops or trashing inside the trash
    if (ctx.inTrashView()) {
      const inSel = !!ctx.tileRefs.get(targetPath)?.selected;
      const targets: ClipItem[] = inSel && ctx.selPaths().length > 1 ? ctx.selPaths() : [{ path: targetPath, isDir }];
      entries.push(
        {
          icon: "folder",
          label: `Restore${inSel && targets.length > 1 ? ` ${targets.length} items` : ""}`,
          action: () => act(() => ctx.restoreFromTrash(targets.map((t) => t.path))),
        },
        {
          icon: "eye",
          label: "Open",
          action: () => act(() => ctx.openFileDefault(targetPath)),
        },
        {
          icon: "trash-can",
          label: `Delete permanently`,
          action: () => act(() => ctx.confirmDeleteForever(targets.map((t) => t.path))),
        },
      );
      const paths = targets.map((t) => t.path);
      return pluginSection(entries, (p) => p.fileMenu?.({ paths }), paths);
    }
    // archive members are read-only URIs, not fs paths: only navigation (a dir
    // member opens deeper) and handing the archive itself to an app elsewhere
    // make sense. Copy/cut/rename/trash/open-with/properties all need a real
    // path, so the menu does not offer them here.
    if (isArchiveUri(ctx.cwd())) {
      const inSel = !!ctx.tileRefs.get(targetPath)?.selected;
      const targets: ClipItem[] = inSel && ctx.selPaths().length > 1 ? ctx.selPaths() : [{ path: targetPath, isDir }];
      if (isDir) {
        entries.push({
          icon: "folder",
          label: "Open",
          action: () => act(() => ctx.navigate(targetPath)),
          submenu: [
            {
              icon: "plus",
              label: "Open in New Tab",
              action: () => act(() => ctx.newTab(targetPath)),
            },
            {
              icon: "border-vertical",
              label: "Open in New Pane",
              action: () => act(() => ctx.openInOtherPane(targetPath)),
            },
          ],
        });
      } else {
        // a member file can't be opened yet (per-entry extract is deferred):
        // openFileDefault refuses an archive URI with an honest toast
        entries.push({
          icon: "eye",
          label: "Open",
          action: () => act(() => ctx.openFileDefault(targetPath)),
        });
      }
      const paths = targets.map((t) => t.path);
      return pluginSection(entries, (p) => p.fileMenu?.({ paths }), paths);
    }
    // Open is directly clickable everywhere; the flyout keeps the variants
    // (dirs: tab/pane/terminal, files: the "Open With…" chooser). Executables
    // get a single Run row instead of Open (xdg-open would land them in the
    // browser/editor) — hover reveals Run in Terminal + Open With….
    const isExec = !isDir && ctx.isExecutable(targetPath);
    if (isDir) {
      const folderSub: ListEntry[] = [
        {
          icon: "plus",
          label: "Open in New Tab",
          action: () => act(() => ctx.newTab(targetPath)),
        },
        {
          icon: "border-vertical",
          label: "Open in New Pane",
          action: () => act(() => ctx.openInOtherPane(targetPath)),
        },
        {
          icon: "terminal",
          label: "Open Terminal Here",
          action: () => act(() => ctx.openTerminalHere(targetPath)),
        },
      ];
      if (isDarwin(platform) && isAppBundle(targetPath)) {
        // macOS: a bundle is a directory on disk but must be LAUNCHED, not
        // entered (Finder semantics); plain folders keep the normal menu.
        entries.push({
          icon: "eye",
          label: "Open",
          action: () => act(() => ctx.openFileDefault(targetPath)),
        });
        entries.push({
          icon: "folder",
          label: "Open as Folder",
          action: () => act(() => ctx.navigate(targetPath)),
          submenu: folderSub,
        });
      } else {
        entries.push({
          icon: "folder",
          label: "Open",
          action: () => act(() => ctx.navigate(targetPath)),
          submenu: folderSub,
        });
      }
    } else if (isExec) {
      entries.push({
        icon: "play",
        label: "Run",
        action: () => act(() => ctx.runExecutable(targetPath)),
        submenu: [
          {
            icon: "terminal",
            label: "Run in Terminal",
            action: () => act(() => ctx.runExecutableInTerminal(targetPath)),
          },
          {
            icon: "cog",
            label: "Open With…",
            action: () => act(() => ctx.openWith(targetPath)),
          },
        ],
      });
    } else {
      entries.push({
        icon: "eye",
        label: "Open",
        action: () => act(() => ctx.openFileDefault(targetPath)),
        submenu: [
          {
            icon: "cog",
            label: "Open With…",
            action: () => act(() => ctx.openWith(targetPath)),
          },
        ],
      });
    }
    entries.push({
      icon: "eye",
      label: isDarwin() ? "Reveal in Finder" : "Show in file manager",
      action: () => act(() => ctx.reveal(targetPath)),
    });
    // actions apply to the whole live selection when the right-clicked tile is
    // part of it (Nautilus behavior), otherwise just this tile
    const inSel = !!ctx.tileRefs.get(targetPath)?.selected;
    const targets: ClipItem[] = inSel && ctx.selPaths().length > 1 ? ctx.selPaths() : [{ path: targetPath, isDir }];
    const nSuffix = inSel && targets.length > 1 ? ` ${targets.length} items` : "";
    entries.push(
      {
        icon: "content-copy",
        label: `Copy${nSuffix}`,
        action: () => act(() => ctx.setClipboard("copy", targets)),
      },
      {
        icon: "content-cut",
        label: `Cut${nSuffix}`,
        action: () => act(() => ctx.setClipboard("cut", targets)),
      },
      {
        icon: "content-duplicate",
        label: `Duplicate${nSuffix}`,
        action: () => act(() => ctx.duplicate(targets.map((t) => t.path))),
      },
      ...(isDir
        ? [
            {
              icon: "content-paste",
              label: pasteLabel(ctx.clipboard()?.items.length ?? 0, " into folder"),
              action: () => act(() => ctx.pasteSmart(targetPath)),
            } satisfies ListEntry,
          ]
        : []),
      {
        icon: "pencil",
        label: targets.length > 1 ? `Rename ${targets.length} items…` : "Rename…",
        action: () =>
          act(() => {
            if (targets.length > 1) ctx.startBulkRename(targets.map((t) => t.path));
            else ctx.startInlineRename(targetPath);
          }),
      },
      {
        icon: "trash-can",
        label: `Trash${nSuffix}`,
        action: () => act(() => ctx.trashPaths(targets.map((t) => t.path))),
      },
    );
    // archive ops: real paths only (a recent:// target is not compressible and
    // a virtual cwd has no place to extract into)
    if (!isVirtualUri(ctx.cwd())) {
      const archives = targets.map((t) => t.path).filter((p) => ctx.canExtract(p));
      if (!isDir && archives.length) {
        entries.push({
          icon: "zip-box",
          label: archives.length > 1 ? `Extract ${archives.length} Archives Here` : "Extract Here",
          action: () => act(() => ctx.extractArchive(archives, ctx.cwd())),
        });
      }
      const formats = ctx.compressionFormats();
      if (formats.length) {
        entries.push({
          icon: "package",
          label: "Compress to…",
          action: () => act(() => ctx.compressTo(targets.map((t) => t.path))),
        });
      }
    }
    entries.push({
      icon: "information",
      label: "Properties…",
      action: () =>
        act(() => ctx.openProperties(inSel && targets.length > 1 ? targets.map((t) => t.path) : targetPath)),
    });
    // Finder tags live in the Properties dialog; macOS only (Linux no-ops)
    if (isDarwin()) {
      entries.push({
        icon: "bookmark",
        label: "Tags…",
        action: () =>
          act(() => ctx.openProperties(inSel && targets.length > 1 ? targets.map((t) => t.path) : targetPath)),
      });
    }
    const paths = targets.map((t) => t.path);
    return pluginSection(entries, (p) => p.fileMenu?.({ paths }), paths);
  };

  const sortEntries = (): ListEntry[] => {
    // nautilus convention: picking a different key sorts it in its natural
    // direction; clicking the active key flips ascending/descending.
    // Direction arrow sits at the row's right edge via hint.
    const pick = (key: SortMode, naturalAsc: boolean): void => {
      act(() => {
        if (ctx.sortState.sortBy === key) ctx.sortState.sortAsc = !ctx.sortState.sortAsc;
        else {
          ctx.sortState.sortBy = key;
          ctx.sortState.sortAsc = naturalAsc;
        }
        void ctx.renderGrid();
      });
    };
    const entry = (key: SortMode, label: string, naturalAsc: boolean): ListEntry => ({
      label,
      ...(ctx.sortState.sortBy === key ? { hintIcon: ctx.sortState.sortAsc ? "arrow-up" : "arrow-down" } : {}),
      action: () => pick(key, naturalAsc),
    });
    return [
      entry("name", "Name", true),
      entry("size", "Size", false),
      entry("mtime", "Modified", true),
      entry("type", "Type", true),
    ];
  };

  const emptyAreaEntries = (_x: number, _y: number): ListEntry[] => {
    const entries: ListEntry[] = [];
    if (ctx.inTrashView()) {
      // Trash is not a workspace: New File/Folder silently no-op here
      // (startInlineCreate guards trash) and pasting would land files with
      // no .trashinfo — so unlike normal dirs it gets Empty Trash + select
      // only, not the create/paste/terminal set.
      entries.push({
        icon: "trash-can",
        label: "Empty Trash",
        action: () => act(() => ctx.confirmEmptyTrash()),
      });
      entries.push(selectAllEntry());
      return pluginSection(entries, (p) => p.emptyAreaMenu?.({ cwd: ctx.cwd() }), [ctx.cwd()]);
    }
    if (isVirtualUri(ctx.cwd())) {
      // read-only virtual views: nothing to paste or create here
      entries.push(selectAllEntry());
      return pluginSection(entries, (p) => p.emptyAreaMenu?.({ cwd: ctx.cwd() }), [ctx.cwd()]);
    }
    entries.push(
      {
        icon: "file",
        label: "New File",
        action: () => act(() => ctx.startInlineCreate("file")),
      },
      {
        icon: "folder-plus",
        label: "New Folder",
        action: () => act(() => ctx.startInlineCreate("folder")),
      },
      selectAllEntry(),
      {
        icon: "content-paste",
        label: pasteLabel(ctx.clipboard()?.items.length ?? 0),
        action: () => act(() => ctx.pasteSmart(ctx.cwd())),
      },
      {
        icon: "information",
        label: "Properties…",
        action: () => act(() => ctx.openProperties(ctx.cwd())),
      },
      // nautilus puts shell access in its own group at the bottom
      { sep: true, label: "", action: () => {} },
      {
        icon: "terminal",
        label: "Open Terminal Here",
        action: () => act(() => ctx.openTerminalHere()),
      },
    );
    return pluginSection(entries, (p) => p.emptyAreaMenu?.({ cwd: ctx.cwd() }), [ctx.cwd()]);
  };

  return { sidebarEntriesFor, fileEntriesFor, sortEntries, emptyAreaEntries };
};
