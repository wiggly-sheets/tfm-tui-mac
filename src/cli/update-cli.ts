// --- `tfm --update`: headless self-update wrapper (no TUI, no renderer).
// The install itself lives in ../app/update-run so the in-app About row runs
// the exact same verified download and atomic swap. ---

import { runSelfUpdate, type UpdateCliDeps } from "../app/update-run";

export type { UpdateCliDeps };

export const runUpdateCli = async (deps: UpdateCliDeps = {}): Promise<number> => (await runSelfUpdate(deps)).code;
