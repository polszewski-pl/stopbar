import {createHash} from 'node:crypto'
import {isSecretPath, isTestConfigPath, isTestPath} from './classify.ts'
import type {Config} from './config.ts'
import {diffEntries, git, lsTree, type Repo, type Snap} from './repo.ts'
import type {Saved} from './store.ts'

const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')

/** One immutable reference tree and the same snapshot used for counting edits.
 * A missing reference prevents review. No file contents or full repository paths. */
export function testReview(repo: Repo, cfg: Config, now: Snap, counted: string, reviewRevision: number) {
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
  const changes = diffEntries(base, now.entries).filter(({path}) => watched(path)).map(({status,path}) => {
    if (isSecretPath(path,cfg.paths)) throw new Error('a protected path cannot be included in this preview')
    return {
      status, path, kind: isTestConfigPath(path,cfg.paths) ? 'config' : 'test',
      before: base.get(path) ?? null, after: now.entries.get(path) ?? null,
    }
  })
  const digest = hash(['stopbar-review-v1', ref, tree, changes])
  return {schemaVersion: 1, tree, digest, protectedHash, counted: counted === now.id, reviewRevision, changes}
}

/** HEAD can advance to the approved protected files on commit. No exception for a moving baseRef. */
export function reviewIssue(repo: Repo, cfg: Config, s: Saved, now: Snap, report?: ReturnType<typeof testReview>) {
  if (!s.review) return
  try {
    const r = report ?? testReview(repo, cfg, now, s.snapshot, 0)
    if (r.protectedHash === s.review.protectedHash &&
        (r.digest === s.review.digest || (!cfg.baseRef && !r.changes.length))) return
    return 'review changed'
  } catch { return 'review unavailable' }
}
