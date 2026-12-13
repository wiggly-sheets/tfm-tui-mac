import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSections,
  isBookmarked,
  loadedSystemPlaces,
  loadSystemPlaces,
  parseLsblk,
  setBookmarked,
  type SystemPlaces,
} from "./places";
import { trashFilesDir } from "./fsutil";
import * as netmount from "./netmount";
import { listDir } from "./listing";
import { isVirtualUri } from "./uri";

const oldConfigHome = process.env.XDG_CONFIG_HOME;
const oldDataHome = process.env.XDG_DATA_HOME;
afterEach(() => {
  if (oldConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = oldConfigHome;
  if (oldDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = oldDataHome;
});

describe("parseLsblk", () => {
  test("walks children, inherits rm, skips loop/zram/ram and system mounts", () => {
    const out = parseLsblk({
      blockdevices: [
        {
          name: "nvme0n1",
          rm: false,
          path: "/dev/nvme0n1",
          children: [{ name: "nvme0n1p2", fstype: "ext4", mountpoints: ["/", "/boot"] }],
        },
        {
          name: "sda",
          rm: true,
          path: "/dev/sda",
          children: [{ name: "sda1", fstype: "vfat", mountpoints: ["/run/media/clark/USB"] }],
        },
        { name: "loop0", fstype: "squashfs", mountpoints: ["/snap/foo"] },
        { name: "zram0", fstype: "swap", mountpoints: ["[SWAP]"] },
      ],
    });
    expect(out.length).toBe(1);
    expect(out[0]!.target).toBe("/run/media/clark/USB");
    expect(out[0]!.removable).toBe(true);
  });

  test("mounted-nowhere with real fs is clickable-to-mount", () => {
    const out = parseLsblk({
      blockdevices: [{ name: "sdb1", path: "/dev/sdb1", fstype: "ext4", mountpoints: [null] }],
    });
    expect(out).toEqual([{ label: "sdb1", target: "", removable: false, device: "/dev/sdb1" }]);
  });

  test("skips pseudo fstypes, snap/docker targets, duplicate targets", () => {
    const out = parseLsblk({
      blockdevices: [
        { name: "sr0", fstype: "iso9660", mountpoints: ["/snap/x"] },
        { name: "dm-0", fstype: "ext4", mountpoints: ["/var/lib/docker/overlay2/x"] },
        { name: "sdc1", fstype: "ext4", mountpoints: ["/mnt/a", "/mnt/a"] },
      ],
    });
    expect(out.map((o) => o.target)).toEqual(["/mnt/a"]);
  });
});

describe("loadSystemPlaces + buildSections", () => {
  test("reads XDG user dirs (skips $HOME entries) and bookmarks, builds sections", async () => {
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      const flat = buildSections().flatMap((s) => s.places);
      expect(flat[0]!.label).toBe("Home");
      expect(flat.some((p) => p.label === "Documents" && p.path === tmp.docs)).toBe(true);
      expect(flat.some((p) => p.label === "mydocs" && p.path === tmp.bookmarkDir && p.bookmarked)).toBe(true);
      expect(flat.some((p) => p.scheme === "recent")).toBe(true);
      expect(flat.some((p) => p.scheme === "starred")).toBe(true);
      expect(flat.some((p) => p.label === "This Device" && p.path === "/")).toBe(true);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });

  test("empty $XDG_CONFIG_HOME means unset, never the cwd-relative file", async () => {
    // only the old `?? ""` behavior would read ./user-dirs.dirs from the cwd
    const root = mkdtempSync(path.join(os.tmpdir(), "tfm-places-empty-"));
    const docs = path.join(root, "docs");
    mkdirSync(docs, { recursive: true });
    writeFileSync(path.join(root, "user-dirs.dirs"), `XDG_DOCUMENTS_DIR="${docs}"\n`);
    const oldCwd = process.cwd();
    process.env.XDG_CONFIG_HOME = "";
    process.env.XDG_DATA_HOME = path.join(root, "data");
    try {
      process.chdir(root);
      await loadSystemPlaces();
      const flat = buildSections().flatMap((s) => s.places);
      expect(flat.some((p) => p.path === docs)).toBe(false);
    } finally {
      process.chdir(oldCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("missing config dir yields empty groups without throwing", async () => {
    process.env.XDG_CONFIG_HOME = path.join(os.tmpdir(), `tfm-places-nonexistent-${process.pid}`);
    await loadSystemPlaces();
    const flat = buildSections().flatMap((s) => s.places);
    expect(flat.some((p) => p.label === "Home")).toBe(true);
    expect(flat.some((p) => p.label === "This Device")).toBe(true);
  });
});

describe("snapshot isolation", () => {
  test("mutating a returned snapshot cannot corrupt the module globals", async () => {
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      const snap = await loadSystemPlaces();
      const before = snap.userDirs.length;
      expect(before).toBeGreaterThan(0);
      snap.userDirs.push({ key: "BOGUS", label: "Bogus", p: "/bogus" });
      snap.bookmarks.length = 0;
      const loaded = loadedSystemPlaces();
      expect(loaded.userDirs).toHaveLength(before);
      expect(loaded.userDirs.some((d) => d.key === "BOGUS")).toBe(false);
      expect(loaded.bookmarks.length).toBeGreaterThan(0);
      // the isBookmarked no-arg fallback still reads the untouched globals
      expect(isBookmarked(tmp.bookmarkDir)).toBe(true);
      // and mutating a loadedSystemPlaces() copy is equally inert
      loaded.mounts.push({ label: "Bogus", target: "/bogus", removable: false, device: "/dev/bogus" });
      expect(loadedSystemPlaces().mounts.some((m) => m.target === "/bogus")).toBe(false);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });

  test("mutating a snapshot element cannot corrupt the module globals", async () => {
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      const snap = await loadSystemPlaces();
      const dirPath = snap.userDirs[0]!.p;
      const markPath = snap.bookmarks[0]!.p;
      snap.userDirs[0]!.p = "/bogus";
      snap.bookmarks[0]!.p = "/bogus";
      const loaded = loadedSystemPlaces();
      expect(loaded.userDirs[0]!.p).toBe(dirPath);
      expect(loaded.bookmarks[0]!.p).toBe(markPath);
      // the isBookmarked no-arg fallback still reads the untouched globals
      expect(isBookmarked(markPath)).toBe(true);
      // loadedSystemPlaces() copies elements too, not just the arrays
      loaded.userDirs[0]!.p = "/bogus-again";
      expect(loadedSystemPlaces().userDirs[0]!.p).toBe(dirPath);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });
});
describe("overlapping loads (generation guard)", () => {
  test("a slow earlier load finishing last does not overwrite fresher globals", async () => {
    const root = path.join(os.tmpdir(), `tfm-places-race-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const home1 = path.join(root, "config1");
    const home2 = path.join(root, "config2");
    const oldDir = path.join(root, "old");
    const newDir = path.join(root, "new");
    for (const d of [path.join(home1, "gtk-3.0"), path.join(home2, "gtk-3.0"), oldDir, newDir]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(path.join(home1, "gtk-3.0", "bookmarks"), `file://${oldDir} old\n`);
    writeFileSync(path.join(home2, "gtk-3.0", "bookmarks"), `file://${newDir} new\n`);
    // hold the FIRST load in flight via its slowest source; the second resolves at once.
    // Each load captures its XDG_CONFIG_HOME-derived paths synchronously at call
    // start, so swapping the env between starts deterministically makes load A
    // read the pre-change file and load B the post-change file.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const spy = spyOn(netmount, "listNetworkMounts").mockImplementation(async () => {
      calls++;
      if (calls === 1) await firstGate;
      return [];
    });
    try {
      process.env.XDG_CONFIG_HOME = home1;
      const slowLoad = loadSystemPlaces(); // reads home1, then blocks on the gate
      process.env.XDG_CONFIG_HOME = home2;
      const freshSnap = await loadSystemPlaces(); // fresher load finishes FIRST
      expect(freshSnap.bookmarks.map((b) => b.label)).toEqual(["new"]);
      releaseFirst();
      const staleSnap = await slowLoad; // stale load finishes last
      // neither the globals nor the stale load's snapshot may show pre-change data
      expect(loadedSystemPlaces().bookmarks.map((b) => b.label)).toEqual(["new"]);
      expect(staleSnap.bookmarks.map((b) => b.label)).toEqual(["new"]);
    } finally {
      spy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("network probe failure preservation", () => {
  test("a failed network probe (null) keeps the last network group instead of blanking it", async () => {
    const mount = {
      path: "/run/user/4242/gvfs/smb-share:server=nas,share=pub",
      uri: "smb://nas/pub",
      label: "nas/pub",
      scheme: "smb",
    };
    let calls = 0;
    const spy = spyOn(netmount, "listNetworkMounts").mockImplementation(async () => {
      calls++;
      // first load: one active mount; second load: probe FAILED (null = unknown)
      return calls === 1 ? [mount] : null;
    });
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      expect(loadedSystemPlaces().network).toEqual([mount]);
      await loadSystemPlaces();
      // null must preserve last-good, exactly like the mounts three-state
      // channel; pre-fix the blind assign (+ [] on failure) blanked the group
      expect(loadedSystemPlaces().network).toEqual([mount]);
    } finally {
      spy.mockRestore();
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });
});

describe("transient read failure preservation", () => {
  // EISDIR (directory where the file belongs) is the deterministic non-ENOENT
  // read error: no chmod/root dependence. A failed read is UNKNOWN, not
  // "empty" — like mounts/network, last-good must survive; ENOENT is a
  // legitimate empty and must still clear.
  test("bookmarks: EISDIR keeps last-good, ENOENT clears", async () => {
    const tmp = mkdtempAndDirs();
    const bmFile = path.join(tmp.configHome, "gtk-3.0", "bookmarks");
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      expect(loadedSystemPlaces().bookmarks.map((b) => b.label)).toEqual(["mydocs"]);
      rmSync(bmFile);
      mkdirSync(bmFile);
      await loadSystemPlaces();
      expect(loadedSystemPlaces().bookmarks.map((b) => b.label)).toEqual(["mydocs"]);
      rmSync(bmFile, { recursive: true, force: true });
      await loadSystemPlaces();
      expect(loadedSystemPlaces().bookmarks).toEqual([]);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });

  test("user-dirs: EISDIR keeps last-good, ENOENT clears (darwin: standard fallback)", async () => {
    const tmp = mkdtempAndDirs();
    const dirsFile = path.join(tmp.configHome, "user-dirs.dirs");
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      expect(loadedSystemPlaces().userDirs.map((d) => d.p)).toContain(tmp.docs);
      rmSync(dirsFile);
      mkdirSync(dirsFile);
      await loadSystemPlaces();
      expect(loadedSystemPlaces().userDirs.map((d) => d.p)).toContain(tmp.docs);
      rmSync(dirsFile, { recursive: true, force: true });
      await loadSystemPlaces();
      // ENOENT no longer returns the preserved list: linux clears to [],
      // darwin substitutes its standard-folders fallback (never tmp.docs)
      expect(loadedSystemPlaces().userDirs.some((d) => d.p === tmp.docs)).toBe(false);
      if (process.platform !== "darwin") expect(loadedSystemPlaces().userDirs).toEqual([]);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });
});

describe("virtual place uris used by places", () => {
  test("recent/starred are virtual", () => {
    expect(isVirtualUri("recent://")).toBe(true);
    expect(isVirtualUri("starred://")).toBe(true);
    expect(isVirtualUri("/home")).toBe(false);
  });
});

describe("trash place", () => {
  test("the Trash row shows before the dir exists and lists empty once load creates it", async () => {
    const root = path.join(os.tmpdir(), `tfm-trash-place-${process.pid}-${Math.random().toString(36).slice(2)}`);
    process.env.XDG_DATA_HOME = path.join(root, "data");
    try {
      await loadSystemPlaces();
      const filesDir = trashFilesDir();
      // loadSystemPlaces prepared the listing dir so navigating there is an
      // empty trash, not a can't-open-this-folder error
      await expect(listDir(filesDir, true, "name", true)).resolves.toEqual([]);
      const flat = buildSections().flatMap((s) => s.places);
      expect(flat.find((p) => p.label === "Trash")?.path).toBe(filesDir);
      // config-driven visibility: the row disappears only when told to
      const hidden = buildSections({ showTrash: false }).flatMap((s) => s.places);
      expect(hidden.some((p) => p.label === "Trash")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("network places", () => {
  test("a remote gvfs bookmark becomes a network place; Connect row always present", async () => {
    const root = path.join(os.tmpdir(), `tfm-net-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const configHome = path.join(root, "config");
    mkdirSync(path.join(configHome, "gtk-3.0"), { recursive: true });
    writeFileSync(path.join(configHome, "gtk-3.0", "bookmarks"), "sftp://bob@example.com/pub remote\n");
    const oldRuntime = process.env.XDG_RUNTIME_DIR;
    try {
      process.env.XDG_CONFIG_HOME = configHome;
      // nonexistent runtime dir -> listNetworkMounts finds no real mounts
      process.env.XDG_RUNTIME_DIR = path.join(root, "runtime");
      await loadSystemPlaces();
      const flat = buildSections().flatMap((s) => s.places);
      expect(flat.some((p) => p.action === "connect" && p.label === "Connect to Server…")).toBe(true);
      const remote = flat.find((p) => p.network && p.networkUri === "sftp://bob@example.com/pub");
      expect(remote?.label).toBe("remote");
      expect(remote?.path).toBeNull();
    } finally {
      if (oldRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = oldRuntime;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("buildSections visibility toggles", () => {
  test("hiding recent/starred drops only those rows, Home stays", async () => {
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      const flat = buildSections({ showRecent: false, showStarred: false }).flatMap((s) => s.places);
      expect(flat.some((p) => p.label === "Home")).toBe(true);
      expect(flat.some((p) => p.scheme === "recent")).toBe(false);
      expect(flat.some((p) => p.scheme === "starred")).toBe(false);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });

  test("hiding user dirs/bookmarks/devices/network drops whole groups", async () => {
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      const flat = buildSections({
        showUserDirs: false,
        showBookmarks: false,
        showDevices: false,
        showNetwork: false,
      }).flatMap((s) => s.places);
      expect(flat.some((p) => p.label === "Documents")).toBe(false);
      expect(flat.some((p) => p.label === "mydocs")).toBe(false);
      expect(flat.some((p) => p.label === "This Device")).toBe(false);
      expect(flat.some((p) => p.action === "connect")).toBe(false);
      // defaults survive the group hides
      expect(flat.some((p) => p.label === "Home")).toBe(true);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });
});

describe("buildSections section titles", () => {
  test("every section carries the title the sidebar renders it under", async () => {
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      const titles = buildSections().map((s) => s.title);
      expect(titles[0]).toBe("Places");
      expect(titles).toContain("Folders");
      expect(titles).toContain("Bookmarks");
      expect(titles).toContain("Devices");
      expect(titles).toContain("Network");
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });

  test("a hidden group takes its title with it (no orphan header)", async () => {
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      const titles = buildSections({
        showUserDirs: false,
        showBookmarks: false,
        showDevices: false,
        showNetwork: false,
      }).map((s) => s.title);
      expect(titles).toEqual(["Places"]);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });
});

describe("explicit snapshot threading", () => {
  test("buildSections(vis, sys) renders the given snapshot, not the loaded globals", async () => {
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      const empty: SystemPlaces = { userDirs: [], bookmarks: [], mounts: [], network: [] };
      const flat = buildSections({}, empty).flatMap((s) => s.places);
      expect(flat.some((p) => p.label === "Documents")).toBe(false);
      expect(flat.some((p) => p.label === "Home")).toBe(true);
      // globals still hold the loaded snapshot for no-arg callers
      expect(
        buildSections()
          .flatMap((s) => s.places)
          .some((p) => p.label === "Documents"),
      ).toBe(true);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });

  test("isBookmarked(dir, sys) reads the given snapshot; no-arg reads last loaded", async () => {
    const tmp = mkdtempAndDirs();
    try {
      process.env.XDG_CONFIG_HOME = tmp.configHome;
      await loadSystemPlaces();
      expect(isBookmarked(tmp.bookmarkDir)).toBe(true);
      const empty: SystemPlaces = { userDirs: [], bookmarks: [], mounts: [], network: [] };
      expect(isBookmarked(tmp.bookmarkDir, empty)).toBe(false);
      const snap: SystemPlaces = { ...empty, bookmarks: [{ p: tmp.bookmarkDir, label: "x" }] };
      expect(isBookmarked(tmp.bookmarkDir, snap)).toBe(true);
    } finally {
      rmSync(tmp.root, { recursive: true, force: true });
    }
  });
});

describe("setBookmarked write lane", () => {
  test("concurrent additions both land (serialized read-modify-write)", async () => {
    const root = path.join(os.tmpdir(), `tfm-bm-lane-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const configHome = path.join(root, "config");
    const dirA = path.join(root, "a");
    const dirB = path.join(root, "b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    process.env.XDG_CONFIG_HOME = configHome;
    try {
      // fired together, no await between: without a lane both reads see the
      // pre-write file and the last writer silently drops the first edit
      await Promise.all([setBookmarked(dirA, true), setBookmarked(dirB, true)]);
      const text = readFileSync(path.join(configHome, "gtk-3.0", "bookmarks"), "utf8");
      expect(text).toContain(`file://${dirA}`);
      expect(text).toContain(`file://${dirB}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("toggle-off removes a hand-written literal-+ bookmark line (equivalent encoding)", async () => {
    const root = path.join(os.tmpdir(), `tfm-bm-lit-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const configHome = path.join(root, "config");
    const bmFile = path.join(configHome, "gtk-3.0", "bookmarks");
    const dirPlus = path.join(root, "a+bnd");
    const dirOther = path.join(root, "other");
    mkdirSync(path.join(configHome, "gtk-3.0"), { recursive: true });
    mkdirSync(dirPlus, { recursive: true });
    mkdirSync(dirOther, { recursive: true });
    // hand-written line: literal "+" where pathToUri writes %2B; it decodes
    // to dirPlus but never string-matches the canonical URI
    writeFileSync(bmFile, `file://${dirOther} Other\nfile://${dirPlus} Label\n`);
    process.env.XDG_CONFIG_HOME = configHome;
    try {
      await setBookmarked(dirPlus, false);
      const text = readFileSync(bmFile, "utf8");
      expect(text).toContain(`file://${dirOther} Other`);
      expect(text).not.toContain("a+bnd");
      expect(text).not.toContain("Label");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("toggle-on does not duplicate when an equivalent-encoding line is present", async () => {
    const root = path.join(os.tmpdir(), `tfm-bm-lit-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const configHome = path.join(root, "config");
    const bmFile = path.join(configHome, "gtk-3.0", "bookmarks");
    const dirPlus = path.join(root, "a+bnd");
    mkdirSync(path.join(configHome, "gtk-3.0"), { recursive: true });
    mkdirSync(dirPlus, { recursive: true });
    writeFileSync(bmFile, `file://${dirPlus} Label\n`);
    process.env.XDG_CONFIG_HOME = configHome;
    try {
      await setBookmarked(dirPlus, true);
      const lines = readFileSync(bmFile, "utf8")
        .split("\n")
        .filter((l) => l.trim());
      expect(lines.filter((l) => l.includes("bnd"))).toHaveLength(1);
      expect(lines).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a rejected write rejects (not swallowed) and does not wedge the lane", async () => {
    const root = path.join(os.tmpdir(), `tfm-bm-lane-${process.pid}-${Math.random().toString(36).slice(2)}`);
    const configHome = path.join(root, "config");
    const dirA = path.join(root, "a");
    mkdirSync(path.join(root, "config"), { recursive: true });
    mkdirSync(dirA, { recursive: true });
    // a regular file where the gtk-3.0 directory must be: the write fails
    writeFileSync(path.join(configHome, "gtk-3.0"), "blocker");
    process.env.XDG_CONFIG_HOME = configHome;
    try {
      await expect(setBookmarked(dirA, true)).rejects.toThrow();
      rmSync(path.join(configHome, "gtk-3.0"));
      // the next write still runs (lane settles on either outcome)
      await setBookmarked(dirA, true);
      const text = readFileSync(path.join(configHome, "gtk-3.0", "bookmarks"), "utf8");
      expect(text).toContain(`file://${dirA}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function mkdtempAndDirs() {
  const root = path.join(os.tmpdir(), `tfm-places-${process.pid}-${Math.random().toString(36).slice(2)}`);
  const configHome = path.join(root, "config");
  const docs = path.join(root, "Documents");
  const bookmarkDir = path.join(root, "bm");
  mkdirSync(configHome, { recursive: true });
  mkdirSync(docs, { recursive: true });
  mkdirSync(bookmarkDir, { recursive: true });
  writeFileSync(
    path.join(configHome, "user-dirs.dirs"),
    `XDG_DOCUMENTS_DIR="${docs}"\nXDG_MUSIC_DIR="${os.homedir()}"\n`,
  );
  mkdirSync(path.join(configHome, "gtk-3.0"), { recursive: true });
  writeFileSync(path.join(configHome, "gtk-3.0", "bookmarks"), `file://${bookmarkDir} mydocs\nnot-a-file-uri\n`);
  return { root, configHome, docs, bookmarkDir };
}
