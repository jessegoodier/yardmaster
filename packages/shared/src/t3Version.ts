// The oldest T3 Code Yardmaster works with: 0.1.13 added structured run results (`--output-schema`),
// run errors in `thread show`, background work in `thread list` and per-model options.
export const MIN_T3_VERSION = '0.1.13';

/** `[major, minor, patch]` of a T3 version such as `0.1.13`, `v0.1.14-nightly.20261127.5332` or `0.2.0-preview.1`. */
export function parseT3Version(version: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * Whether a T3 version is at least MIN_T3_VERSION. Pre-release builds (`-nightly.*`, `-preview.*`) count as
 * their base version. Null for a version this can't read, which callers treat as "can't tell".
 */
export function meetsMinT3Version(version: string, min = MIN_T3_VERSION): boolean | null {
  const v = parseT3Version(version);
  const m = parseT3Version(min);
  if (!v || !m) return null;
  for (let i = 0; i < 3; i++) if (v[i] !== m[i]) return v[i]! > m[i]!;
  return true;
}
