// --- Archive folder view member cache: one container listing is cached, keyed
// on its mtime. A tar listing decompresses the whole container, so re-asking
// on every repaint is wasteful. Kept here (not in fs/archive, which another
// worker owns this wave) as a single-purpose module. ---

import { statSync } from "node:fs";
import { detectArchiveFormat, listArchiveContents, type ArchiveEntryInfo } from "../fs/archive";

export type ArchiveMembers = (archive: string) => Promise<ArchiveEntryInfo[] | null>;

export const makeArchiveMembers = (): ArchiveMembers => {
  let archiveCache: { archive: string; sig: string; entries: ArchiveEntryInfo[] | null } | null = null;
  return async (archive: string): Promise<ArchiveEntryInfo[] | null> => {
    const fmt = detectArchiveFormat(archive);
    if (!fmt) return null;
    let sig: string;
    try {
      const st = statSync(archive);
      if (!st.isFile()) return null;
      sig = String(st.mtimeMs);
    } catch {
      return null;
    }
    if (archiveCache && archiveCache.archive === archive && archiveCache.sig === sig) return archiveCache.entries;
    const entries = await listArchiveContents(fmt, archive);
    archiveCache = { archive, sig, entries };
    return entries;
  };
};
