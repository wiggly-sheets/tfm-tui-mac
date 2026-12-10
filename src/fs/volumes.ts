import { diskutilBin, diskutilEjectArgv, diskutilMountArgv, isDarwin } from "./darwin";

// Volume mount command (darwin: diskutil; linux: udisksctl).
export const mountCommand = (device: string): [string, ...string[]] =>
  isDarwin()
    ? ([diskutilBin(), ...diskutilMountArgv(device)] as [string, ...string[]])
    : (["udisksctl", "mount", "-b", device] as [string, ...string[]]);

// Volume eject/unmount command.
export const ejectCommand = (device: string): [string, ...string[]] =>
  isDarwin()
    ? ([diskutilBin(), ...diskutilEjectArgv(device)] as [string, ...string[]])
    : (["udisksctl", "unmount", "-b", device] as [string, ...string[]]);
