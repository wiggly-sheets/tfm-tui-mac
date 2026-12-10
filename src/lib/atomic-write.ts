// --- tmp+rename atomic file write, pulled out of ../fs/fsutil so the
// config lane (../config/config) can write without importing the fs leaf.
// A crash or EDQUOT mid-write never leaves a truncated file at the target
// path. Used for caches keyed by content version — a partial write there
// would be served as a valid hit forever. ---
import { rename as fsRename, rm, writeFile } from "node:fs/promises";

export const atomicWriteFile = async (p: string, data: Uint8Array | string): Promise<void> => {
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, data);
  try {
    await fsRename(tmp, p);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
};
