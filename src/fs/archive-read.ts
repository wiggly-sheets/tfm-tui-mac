import { statSync } from "node:fs";
import { detectArchiveFormat, readTarEntries, readZipEntryInfos, type ArchiveFormat } from "./archive";

// --- READ-ONLY archive listing for the preview pane: entry name + size per
// row. The archive ENGINE (header walks, extract/compress plans, tool argv, the
// js lanes) lives in ./archive.ts — this file only picks the formats it can
// read in-process, applies its memory caps, and caches the last listing.
// Nothing here extracts, writes, or descends into an archive. Never throws, so
// a corrupt or exotic container paints nothing instead of dying. ---

// one preview row: the pane has no room for the isDir/link columns. Named
// ArchiveListEntry, not ArchiveEntryInfo — archive.ts has its own richer
// ArchiveEntryInfo and the two types must not share a name.
export type ArchiveListEntry = { name: string; size: number };

// in-RAM parse: the preview must never OOM the renderer to list a container
export const ARCHIVE_LIST_MAX_BYTES = 64 * 1024 * 1024;
// shortcut: the .tar.gz lane gunzips in one shot, so only small ones get
// listed (a 64MB compressed stream can expand to gigabytes of headers),
// upgrade when a streaming gunzip is available for the header walk.
const ARCHIVE_GZ_MAX_BYTES = 16 * 1024 * 1024;
// rows the pane will hold; it shows far fewer. The in-process readers stop
// walking at this cap, so an over-limit container never builds the full list.
export const ARCHIVE_LIST_MAX_ENTRIES = 5000;

// formats the in-process readers cover. 7z/rar/cab need their binaries, so
// their preview falls through to the generic file card.
const READABLE: ReadonlySet<ArchiveFormat> = new Set<ArchiveFormat>(["tar", "tar.gz", "zip"]);

// entries of `file`, or null when there is nothing to list (not an archive we
// read, unreadable, unparseable, or past the memory guard the pane's render
// loop needs).
//
// ONE-entry (path, mtime, size, limit) cache: the preview re-renders this on
// every repaint (both panes, quicklook), and a tar.gz listing gunzips the
// whole container in one shot. A changed container moves mtime/size, so the
// key invalidates itself; the caps are checked before the read either way.
let lastList: { key: string; entries: ArchiveListEntry[] } | null = null;

export const readArchiveEntries = async (
  file: string,
  fmt: ArchiveFormat | null = detectArchiveFormat(file),
  limit = ARCHIVE_LIST_MAX_ENTRIES,
): Promise<ArchiveListEntry[] | null> => {
  if (!fmt || !READABLE.has(fmt)) return null;
  try {
    const st = statSync(file, { throwIfNoEntry: false });
    if (!st?.isFile()) return null;
    const cap = fmt === "tar.gz" ? ARCHIVE_GZ_MAX_BYTES : ARCHIVE_LIST_MAX_BYTES;
    if (st.size > cap) return null;
    const key = `${file}\u0000${st.mtimeMs}\u0000${st.size}\u0000${limit}`;
    if (lastList?.key === key) return lastList.entries;
    const raw = new Uint8Array(await Bun.file(file).bytes());
    // the row cap goes INTO the walk: an over-limit container stops at `limit`
    // instead of parsing every member first.
    const found =
      fmt === "zip"
        ? readZipEntryInfos(raw, limit)
        : readTarEntries(fmt === "tar.gz" ? Bun.gunzipSync(raw) : raw, limit);
    // null = corrupt container (zip walk failed, or tar bad before any
    // complete entry): an empty folder view would be a lie, the generic
    // file card is not. A tar truncated after complete entries lists those.
    if (!found) return null;
    const entries = found.map((e) => ({ name: e.name, size: e.size ?? 0 }));
    lastList = { key, entries };
    return entries;
  } catch {
    return null;
  }
};
