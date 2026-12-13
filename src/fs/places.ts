import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileUriToPath, pathToUri } from "./uri";
import { trashFilesDir } from "./fsutil";
import { envOr } from "../lib/env";
import { parseServerInput, warmNetworkMountCache } from "./network";
import { darwinMountEntries, diskutilBin, isDarwin, parseDiskutilListPlist, parseMountTable } from "./darwin";
import { listNetworkMounts, normUri, type NetworkMount } from "./netmount";

// --- System places sources, Nautilus-style: XDG user dirs, GTK bookmarks,
// lsblk mounts and the sidebar section model built from them. Owns the
// loaded state behind accessors; callers re-run loadSystemPlaces() to
// refresh. No renderer, no UI state. ---

const execFileP = promisify(execFile);
const home = os.homedir();

export type Place = {
  icon: string;
  label: string;
  path: string | null;
  ejectable: boolean;
  device?: string;
  mountDevice?: string;
  scheme?: "recent" | "starred";
  bookmarked?: boolean;
  // network locations (gvfs): `action:"connect"` opens the server prompt,
  // `networkUri` is the gvfs URI for an active mount or a saved connection
  network?: boolean;
  networkUri?: string;
  action?: "connect";
};

// One sidebar group + the title the sidebar paints above it (see
// [ui] sidebar-section-titles). Title rides with the group so a section hidden
// by [ui] sidebar-show-* can never leave an orphan header.
export type SidebarSection = { title: string; places: Place[] };

type UserDir = { key: string; label: string; p: string };

type MountEntry = { label: string; target: string; removable: boolean; device: string };

type BookmarkEntry = { p: string; label: string; remote?: boolean; uri?: string };

// Last snapshot loadSystemPlaces() returned, kept so the no-arg readers
// (loadedSystemPlaces(), the buildSections() default, the isBookmarked()
// fallback) still work for callers holding no snapshot. Not dead:
// loadSystemPlaces itself falls back to sysMounts when a mount probe fails.
let sysUserDirs: UserDir[] = [];
let sysBookmarks: BookmarkEntry[] = [];
let sysMounts: MountEntry[] = [];
let sysNetwork: NetworkMount[] = [];
// generation token: only the latest-started load may assign the globals above;
// a slow earlier load settling last must not overwrite fresher data with its own
let loadGen = 0;

export const loadSystemPlaces = async (): Promise<SystemPlaces> => {
  const gen = ++loadGen;
  // warm the darwin mount-table cache before user actions: isNetworkPath must
  // never spawn synchronously on the watcher/trash hot paths (Linux never
  // reads that cache, so don't pay for the probe there)
  if (isDarwin()) void warmNetworkMountCache();
  // four independent sources — await them concurrently so the sidebar load costs
  // the slowest one (lsblk ~20ms), not their sum (~60ms serialized)
  const [dirs, marks, mounts, network] = await Promise.all([
    readUserDirs(),
    readBookmarks(),
    listMounts(),
    listNetworkMounts(),
  ]);
  // stale settle: a newer load started while this one was in flight, so the
  // globals belong to it (or to the previous load if it is still running) —
  // return a copy of those instead of overwriting them with our older results
  if (gen !== loadGen) return loadedSystemPlaces();
  // a FAILED user-dirs read is UNKNOWN, not "no folders": keep the last
  // list so one transient read error does not empty the Folders section
  sysUserDirs = dirs ?? sysUserDirs;
  // a FAILED bookmarks read is UNKNOWN, not "none saved": keep the last
  // group so one transient read error does not blank the Bookmarks section
  sysBookmarks = marks ?? sysBookmarks;
  // a FAILED mount probe is UNKNOWN, not "no devices": keep the last list so
  // one wedged diskutil/lsblk does not empty the Devices section
  sysMounts = mounts ?? sysMounts;
  // a FAILED network probe is UNKNOWN, not "none mounted": keep the last
  // group so one wedged mount probe does not blank the Network section
  sysNetwork = network ?? sysNetwork;
  // copied one level deep: fresh arrays AND fresh elements (every entry is a
  // flat plain object), so a caller mutating its snapshot must never corrupt
  // the module globals the no-arg readers (loadedSystemPlaces/isBookmarked) use
  const snapshot: SystemPlaces = {
    userDirs: sysUserDirs.map((d) => ({ ...d })),
    bookmarks: sysBookmarks.map((b) => ({ ...b })),
    mounts: sysMounts.map((m) => ({ ...m })),
    network: sysNetwork.map((n) => ({ ...n })),
  };
  // The Trash row shows as soon as [ui] sidebar-show-trash is on, even before
  // the first item is trashed — make sure its FILES dir exists so the view is
  // an empty trash rather than a can't-open-this-folder error pane. Best-effort:
  // a read-only home leaves the row visible with the error it must report.
  try {
    await mkdir(trashFilesDir(), { recursive: true });
  } catch {}
  return snapshot;
};

const xdgUserDirsFile = () => path.join(envOr("XDG_CONFIG_HOME", path.join(home, ".config")), "user-dirs.dirs");

const XDG_LABELS: Record<string, string> = {
  XDG_DESKTOP_DIR: "Desktop",
  XDG_DOWNLOAD_DIR: "Downloads",
  XDG_DOCUMENTS_DIR: "Documents",
  XDG_MUSIC_DIR: "Music",
  XDG_PICTURES_DIR: "Pictures",
  XDG_VIDEOS_DIR: "Videos",
};

const expandXdgValue = (raw: string): string => {
  const v = raw.trim().replace(/^"(.*)"$/, "$1");
  return v.replace(/^\$HOME/, home).replace(/^~/, home);
};

async function readUserDirs(): Promise<UserDir[] | null> {
  // stat gate is shared by both the XDG and the darwin fallback lists
  const out: UserDir[] = [];
  const add = (key: string, label: string, p: string): void => {
    // XDG rule (and nautilus): pointing at $HOME disables the entry
    if (!p || p === home) return;
    try {
      if (!statSync(p).isDirectory()) return;
    } catch {
      return;
    }
    out.push({ key, label, p });
  };
  try {
    const text = await readFile(xdgUserDirsFile(), "utf8");
    for (const line of text.split("\n")) {
      const m = line.match(/^(XDG_[A-Z_]+_DIR)\s*=\s*(.+)$/);
      const key = m?.[1];
      const value = m?.[2];
      if (!key || !value) continue;
      const label = XDG_LABELS[key];
      if (!label) continue;
      add(key, label, expandXdgValue(value));
    }
    return out.sort((a, b) => (a.key < b.key ? -1 : 1));
  } catch (err) {
    // only ENOENT is a legitimate empty: any other read error (EACCES,
    // EISDIR, ESTALE, EMFILE, EIO, …) is a FAILED probe — null tells the
    // caller to keep the last-good Folders instead of blanking them
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
    // darwin has no user-dirs.dirs: fall back to the standard mac folders
    // (Movies, not Videos) so the Folders section isn't empty by default
    if (!isDarwin()) return [];
    for (const [dir, label] of [
      ["Desktop", "Desktop"],
      ["Downloads", "Downloads"],
      ["Documents", "Documents"],
      ["Music", "Music"],
      ["Pictures", "Pictures"],
      ["Movies", "Movies"],
      ["Public", "Public"],
    ] as Array<[string, string]>) {
      add(dir, label, path.join(home, dir));
    }
    return out;
  }
}

// one gtk-bookmarks line → entry (file:// dir, or a remote connection URI
// kept so saved servers persist across sessions). Shared by the Linux read
// and the darwin best-effort read (a synced gtk file still parses there).
export const parseBookmarkLine = (line: string): BookmarkEntry | null => {
  if (!line.trim()) return null;
  const sp = line.indexOf(" ");
  const uri = sp === -1 ? line : line.slice(0, sp);
  const label = sp === -1 ? "" : line.slice(sp + 1).trim();
  if (uri.startsWith("file://")) {
    const p = fileUriToPath(uri);
    if (!p) return null;
    try {
      if (!statSync(p).isDirectory()) return null;
    } catch {
      return null;
    }
    return { p, label: label || path.basename(p) };
  }
  // remote gvfs bookmark (sftp://, smb://, …) — kept so saved connections
  // persist across sessions and Nautilus shares the same list
  const parsed = parseServerInput(uri);
  if (!parsed) return null;
  return { p: "", label: label || parsed.label, remote: true, uri: parsed.uri };
};

async function readBookmarks(): Promise<BookmarkEntry[] | null> {
  try {
    const file = gtkBookmarksFile();
    const text = await readFile(file, "utf8");
    const out: BookmarkEntry[] = [];
    for (const line of text.split("\n")) {
      const b = parseBookmarkLine(line);
      if (b) out.push(b);
    }
    return out;
  } catch (err) {
    // only ENOENT is a legitimate empty: any other read error (EACCES,
    // EISDIR, ESTALE, EMFILE, EIO, …) is a FAILED probe — null tells the
    // caller to keep the last-good Bookmarks instead of blanking them
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return null;
    // darwin: Finder favorites live in an opaque sfl store (sfltool exposes
    // no plain URLs — probed), so there is nothing to import; the gtk file
    // above is the only best-effort source and it is usually absent
    return [];
  }
}

// --- GTK bookmark toggle (properties dialog; folders only, nautilus-compatible) ---
const gtkBookmarksFile = (): string =>
  path.join(envOr("XDG_CONFIG_HOME", path.join(home, ".config")), "gtk-3.0", "bookmarks");

// Without an explicit snapshot this reads the module-level last-loaded
// bookmarks (sysBookmarks, updated by loadSystemPlaces) — the properties
// dialog opens without a snapshot in hand, so the fallback stays load-bearing.
export const isBookmarked = (dir: string, sys?: SystemPlaces): boolean =>
  (sys ? sys.bookmarks : sysBookmarks).some((b) => !b.remote && b.p && path.resolve(b.p) === path.resolve(dir));

// Bookmark writes are read-modify-write on ONE gtk file: serialize them
// on one promise lane (a rejected write runs the next on either settle)
// so back-to-back toggles from different UI surfaces cannot interleave
// their reads and writes and lose an edit. Unlike recent.ts's starred
// lane, this one must NOT swallow errors — callers' .catch notify/revert
// depends on the rejection.
let bookmarkLane: Promise<void> = Promise.resolve();
const enqueueBookmarkWrite = (write: () => Promise<void>): Promise<void> => {
  const next = bookmarkLane.then(write, write);
  bookmarkLane = next;
  return next;
};

// rewrite preserving order + custom labels; additions go last (nautilus does too).
// Reads/writes the gtk file directly, never sysBookmarks — callers re-run
// loadSystemPlaces() after toggling so the sidebar snapshot follows.
const writeBookmarked = async (dir: string, on: boolean): Promise<void> => {
  const file = gtkBookmarksFile();
  let lines: string[] = [];
  try {
    lines = (await readFile(file, "utf8")).split("\n");
  } catch {}
  const uri = pathToUri(dir);
  const target = path.resolve(dir);
  // drop by DECODED path, not raw token: a hand-written line may encode the
  // same dir differently (literal "+" vs "%2B") and must still toggle off /
  // dedupe; non-file or undecodable tokens keep their line
  const kept = lines.filter((l) => {
    if (!l.trim()) return false;
    const tok = l.split(" ")[0] ?? "";
    if (tok === uri) return false;
    const decoded = fileUriToPath(tok);
    return !(decoded !== null && path.resolve(decoded) === target);
  });
  if (on) kept.push(uri);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, kept.join("\n") + (kept.length ? "\n" : ""), "utf8");
};

export const setBookmarked = (dir: string, on: boolean): Promise<void> =>
  enqueueBookmarkWrite(() => writeBookmarked(dir, on));

const PSEUDO_FSTYPES = new Set([
  "squashfs",
  "tmpfs",
  "devtmpfs",
  "proc",
  "sysfs",
  "efivarfs",
  "overlay",
  "ramfs",
  "devfs",
  "cgroup",
]);
const SYSTEM_MOUNTS = new Set(["/", "/boot", "/boot/efi", "/efi", "/swap"]);

// lsblk's `-J` payload: only these fields are read, and any of them may be
// missing (or mistyped) on an odd util-linux build — so they are typed to what
// the code assumes rather than to what the JSON is guaranteed to carry.
type LsblkNode = {
  name?: string;
  label?: string;
  path?: string;
  rm?: boolean;
  fstype?: string | null;
  mountpoint?: string;
  mountpoints?: Array<string | { mountpoint?: string }>;
  children?: LsblkNode[];
  blockdevices?: LsblkNode[];
};

export function parseLsblk(json: unknown): MountEntry[] {
  const out: MountEntry[] = [];
  const visit = (nodes: unknown, parentRm: boolean): void => {
    if (!Array.isArray(nodes)) return;
    for (const raw of nodes) {
      const n = raw as LsblkNode;
      const name: string = n?.name ?? "";
      const rm = !!n?.rm || parentRm;
      if (/^(loop|zram|ram\d+)/.test(name)) {
        const kids = n?.children;
        if (Array.isArray(kids)) visit(kids, rm);
        continue;
      }
      const fstype: string | null | undefined = n?.fstype;
      let mps: string[] = [];
      const rawMps = n?.mountpoints;
      if (Array.isArray(rawMps)) {
        mps = rawMps.map((m) => (typeof m === "string" ? m : m?.mountpoint)).filter((m): m is string => !!m);
      } else if (typeof n?.mountpoint === "string") {
        mps = [n.mountpoint];
      }
      const device = n?.path ?? `/dev/${name}`;
      if (mps.length === 0) {
        // mounted-nowhere but has a filesystem -> clickable to mount (nautilus behavior)
        if (fstype && !PSEUDO_FSTYPES.has(fstype)) {
          out.push({ label: n?.label || name, target: "", removable: rm, device });
        }
      }
      for (const target of mps) {
        if (!target || target.startsWith("[")) continue;
        if (SYSTEM_MOUNTS.has(target)) continue;
        if (target.startsWith("/snap") || target.startsWith("/var/lib/docker")) continue;
        const label = n?.label || path.basename(target) || name;
        if (!out.some((o) => o.target === target)) out.push({ label, target, removable: rm, device });
      }
      if (Array.isArray(n?.children)) visit(n.children, rm);
    }
  };
  visit((json as LsblkNode | null | undefined)?.blockdevices ?? [], false);
  return out;
}

// The device list has THREE states: a list ("here they are"), [] ("the probe
// succeeded, there are no devices"), null ("the probe FAILED" — a wedged
// helper, a missing binary, garbage output — UNKNOWN, not empty).
async function listMounts(): Promise<MountEntry[] | null> {
  // darwin: diskutil labels first, `mount` fallback (lsblk/udisksctl are
  // Linux-only). Either may fail (wedged diskutil) -> probe unknown.
  if (isDarwin()) {
    const dutil = diskutilBin();
    try {
      const { stdout } = await execFileP(dutil, ["list", "-plist"], { timeout: 10_000 });
      const volumes = parseDiskutilListPlist(String(stdout ?? ""));
      let mounts: ReturnType<typeof parseMountTable> = [];
      try {
        const r = await execFileP("mount", [], { timeout: 10_000 });
        mounts = parseMountTable(String(r.stdout ?? ""));
      } catch {}
      const entries = darwinMountEntries(volumes, mounts);
      if (entries.length) return entries;
    } catch {}
    try {
      const { stdout } = await execFileP("mount", [], { timeout: 10_000 });
      return darwinMountEntries([], parseMountTable(String(stdout ?? "")));
    } catch {
      return null;
    }
  }
  try {
    // timeout: a wedged lsblk must not stall the sidebar load forever
    const { stdout } = await execFileP("lsblk", ["-J", "-o", "NAME,PATH,RM,LABEL,FSTYPE,MOUNTPOINTS,MOUNTPOINT"], {
      timeout: 10_000,
    });
    return parseLsblk(JSON.parse(stdout));
  } catch {
    // unparseable output is a failed probe, not "no devices"
    return null;
  }
}

export type SidebarVisibility = {
  showRecent?: boolean;
  showStarred?: boolean;
  showTrash?: boolean;
  showUserDirs?: boolean;
  showBookmarks?: boolean;
  showDevices?: boolean;
  showNetwork?: boolean;
};

// The system sources the groups derive from. Injectable so a caller owns the
// snapshot it renders instead of reading whatever loadSystemPlaces() last left
// in this module (process-wide state).
export type SystemPlaces = {
  userDirs: UserDir[];
  bookmarks: BookmarkEntry[];
  mounts: MountEntry[];
  network: NetworkMount[];
};

// same one-level copy contract as the loadSystemPlaces() snapshot: callers
// own what they get, elements included
export const loadedSystemPlaces = (): SystemPlaces => ({
  userDirs: sysUserDirs.map((d) => ({ ...d })),
  bookmarks: sysBookmarks.map((b) => ({ ...b })),
  mounts: sysMounts.map((m) => ({ ...m })),
  network: sysNetwork.map((n) => ({ ...n })),
});

export function buildSections(vis: SidebarVisibility = {}, sys: SystemPlaces = loadedSystemPlaces()): SidebarSection[] {
  const { showRecent = true, showStarred = true, showTrash = true } = vis;
  const { showUserDirs = true, showBookmarks = true, showDevices = true, showNetwork = true } = vis;
  const trashFilesDirPath = trashFilesDir();
  const defaults: Place[] = [{ icon: "home", label: "Home", path: home, ejectable: false }];
  if (showRecent) defaults.push({ icon: "clock", label: "Recent", path: null, ejectable: false, scheme: "recent" });
  if (showStarred) defaults.push({ icon: "star", label: "Starred", path: null, ejectable: false, scheme: "starred" });
  // the row is config-driven, not existence-driven: a missing dir still lists
  // as an empty trash (loadSystemPlaces creates it), and hiding is explicit
  if (showTrash) defaults.push({ icon: "trash-can", label: "Trash", path: trashFilesDirPath, ejectable: false });

  const dirs: Place[] = showUserDirs
    ? sys.userDirs.map((d) => ({ icon: "folder", label: d.label, path: d.p, ejectable: false }))
    : [];

  const bookmarks: Place[] = showBookmarks
    ? sys.bookmarks
        .filter((b) => !b.remote)
        .map((b) => ({
          icon: "bookmark",
          label: b.label,
          path: b.p,
          ejectable: false,
          bookmarked: true,
        }))
    : [];

  const devices: Place[] = [
    { icon: "harddisk", label: "This Device", path: "/", ejectable: false },
    ...sys.mounts.map(
      (m): Place => ({
        icon: m.removable ? "usb" : "harddisk",
        label: m.label,
        path: m.target || null,
        ejectable: m.removable && !!m.target,
        device: m.device,
        mountDevice: m.target ? undefined : m.device,
      }),
    ),
  ];

  // Network: an always-present "Connect to Server…" row, active gvfs mounts,
  // and saved remote bookmarks that aren't mounted yet (click connects). A
  // bookmark whose share is already mounted is shown once, as the mount.
  const mounted = new Map(sys.network.map((m) => [normUri(m.uri), m]));
  const network: Place[] = [
    { icon: "network", label: "Connect to Server…", path: null, ejectable: false, action: "connect" },
    ...sys.network.map(
      (m): Place => ({
        icon: "network",
        label: m.label,
        path: m.path,
        ejectable: false,
        network: true,
        networkUri: m.uri,
      }),
    ),
    ...sys.bookmarks
      .filter((b) => b.remote && b.uri && !mounted.has(normUri(b.uri)))
      .map(
        (b): Place => ({
          icon: "network",
          label: b.label,
          path: null,
          ejectable: false,
          network: true,
          networkUri: b.uri,
        }),
      ),
  ];

  const sections: SidebarSection[] = [{ title: "Places", places: defaults }];
  if (dirs.length) sections.push({ title: "Folders", places: dirs });
  if (bookmarks.length) sections.push({ title: "Bookmarks", places: bookmarks });
  if (showDevices) sections.push({ title: "Devices", places: devices });
  if (showNetwork) sections.push({ title: "Network", places: network });
  return sections;
}
