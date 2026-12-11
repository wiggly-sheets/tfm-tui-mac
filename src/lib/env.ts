// --- Environment lookup with XDG semantics: per the XDG basedir spec an
// empty variable means unset, so `process.env.X ?? fallback` is wrong — it
// keeps "" and path.join("", ...) resolves cwd-relative. envOr treats ""
// like undefined. Leaf module (no imports) so config, fs and lib share it. ---

export const envOr = (name: string, fallback: string): string => process.env[name] || fallback;
