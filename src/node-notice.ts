// Node 26 before 26.15.1: malformed JSON can corrupt memory in JSON.parse (CVE-2026-143945), and every hook parses
// client input. Lines 22 and 24 do not have the affected code.
// https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability
const FIXED = [26, 15, 1] as const

/** What to do about this Node version, or null. A pre-release of the fixed version counts as older than it. */
export function nodeNotice(version: string): string | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(version)
  if (!m || Number(m[1]) !== FIXED[0]) return null
  const minor = Number(m[2]) - FIXED[1], patch = Number(m[3]) - FIXED[2]
  const older = minor < 0 || (minor === 0 && (patch < 0 || (patch === 0 && m[4] !== undefined)))
  return older ? `Node ${FIXED[0]} before ${FIXED.join('.')} has a critical JSON.parse vulnerability (CVE-2026-143945): upgrade to ${FIXED.join('.')} or later` : null
}
