// --- Lazy singleton helper: one instance per process, created on first use.
// Mirrors the `let shared: T | null = null; if (!shared) shared = factory();`
// idiom so tests keep using `makeX` for isolation while callers share one. ---
export const singleton = <T>(factory: () => T): (() => T) => {
  let instance: T | null = null;
  return () => {
    instance ??= factory();
    return instance;
  };
};
