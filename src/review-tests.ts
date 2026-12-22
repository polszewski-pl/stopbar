import {createHash} from 'node:crypto'
import {isSecretPath, isTestConfigPath, isTestPath} from './classify.ts'
import type {Config} from './config.ts'
import {decode} from './engine.ts'
import {diffEntries, git, lsTree, type Repo, type Snap} from './repo.ts'
import type {Saved} from './store.ts'

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')

/** The protected files of one immutable reference tree against the snapshot used for counting edits.
 * A missing reference prevents the comparison. */
function compareTests(repo: Repo, cfg: Config, now: Snap) {
  const ref = cfg.baseRef ?? 'HEAD'
  let tree: string
  try { tree = git(repo.root, ['rev-parse', '--verify', '--end-of-options', ref + '^{tree}']).trim() }
  catch {
    // Only the implicit HEAD of a new repository may stand for the empty tree.
    if (cfg.baseRef || git(repo.root, ['rev-list', '-n', '1', '--all', '--reflog']).trim()) throw new Error('test review base unavailable')
    git(repo.root, ['symbolic-ref', '-q', 'HEAD'])
    tree = 'unborn'
  }
  if (!/^(?:unborn|[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) throw new Error('test review requires a resolved base tree')
  const base = tree === 'unborn' ? new Map<string,string>() : lsTree(repo.root, tree, null)
  const watched = (path: string) => isTestConfigPath(path, cfg.paths) || isTestPath(path, cfg.paths)
  const protectedHash = hash([...now.entries].filter(([p]) => watched(p)).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0))
  const changes = diffEntries(base, now.entries).filter(({path}) => watched(path)).map(({status,path}) => ({
    status, path, kind: isTestConfigPath(path,cfg.paths) ? 'config' : 'test',
    before: base.get(path) ?? null, after: now.entries.get(path) ?? null,
  }))
  const digest = hash(['stopbar-review-v1', ref, tree, changes])
  return {tree, digest, protectedHash, changes}
}

/** The preview for a reviewer. No file contents or full repository paths. */
export function testReview(repo: Repo, cfg: Config, now: Snap, counted: string, reviewRevision: number) {
  const {tree, digest, protectedHash, changes} = compareTests(repo, cfg, now)
  if (changes.some(({path}) => isSecretPath(path,cfg.paths))) throw new Error('a protected path cannot be included in this preview')
  return {schemaVersion: 1, tree, digest, protectedHash, counted: counted === now.id, reviewRevision, changes}
}

type Compared = Pick<ReturnType<typeof compareTests>, 'changes'>
/** One id per change that the kernel counts as suspicious: test config, or a test that exists in the reference tree. */
const suspiciousIds = ({changes}: Compared) => changes.filter(c => c.kind === 'config' || c.before !== null)
  .map(c => hash(['stopbar-approved-v1', c.kind, c.path, c.before, c.after])).sort()

/** What an approval by revision alone covers. New tests, code edits and changes that are no longer there need no entry. */
export const approvedChanges = (repo: Repo, cfg: Config, now: Snap) => suspiciousIds(compareTests(repo, cfg, now))

/** HEAD can advance to the approved protected files on commit. No exception for a moving baseRef. */
export function reviewIssue(repo: Repo, cfg: Config, s: Saved, now: Snap, report?: ReturnType<typeof testReview>) {
  if (!s.review) {
    // Tainted tests already block. Without a suspicious edit there was nothing to approve.
    const v = decode(s.kernel)
    if (v.testsTainted || !v.suspRev) return
    try {
      // A state saved before 1.6.0 has no list: every suspicious change that is still there needs a new review.
      const known = new Set(s.approvedChanges ?? [])
      return suspiciousIds(report ?? compareTests(repo, cfg, now)).every(id => known.has(id)) ? undefined : 'review changed'
    } catch { return 'review unavailable' }
  }
  try {
    const r = report ?? testReview(repo, cfg, now, s.snapshot, 0)
    if (r.protectedHash === s.review.protectedHash &&
        (r.digest === s.review.digest || (!cfg.baseRef && !r.changes.length))) return
    return 'review changed'
  } catch { return 'review unavailable' }
}
