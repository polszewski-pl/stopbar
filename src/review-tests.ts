import {createHash} from 'node:crypto'
import {join} from 'node:path'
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

/** The report with the added and removed lines of each file: a help for the reader, outside the digest. `null`: Git
 *  counts no lines, as in a binary file. Call it under the lock, for the snapshot the report was made from. */
export function withLineCounts(repo: Repo, report: ReturnType<typeof testReview>) {
  const tree = report.tree === 'unborn' ? git(repo.root, ['hash-object', '-t', 'tree', '--stdin'], undefined, '') : report.tree
  const rows = git(repo.root, ['--no-optional-locks', 'diff', '--cached', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', tree, '--'],
    {GIT_INDEX_FILE: join(repo.stateDir, 'snapshot.index')}).split('\0')
  const lines = new Map(rows.map(row => /^(\d+|-)\t(\d+|-)\t([^]*)$/.exec(row)).filter(m => m !== null).map(m => [m[3], [m[1], m[2]]]))
  const count = (text: string | undefined) => text === undefined || text === '-' ? null : Number(text)
  return {...report, changes: report.changes.map(c => {
    const [added, removed] = (lines.get(c.path) ?? []).map(count)
    return {...c, added: added ?? null, removed: removed ?? null, onlyAdded: added == null || removed == null ? null : added > 0 && removed === 0}
  })}
}

type Compared = Pick<ReturnType<typeof compareTests>, 'changes'>
const changeId = (c: Compared['changes'][number]) => hash(['stopbar-approved-v1', c.kind, c.path, c.before, c.after])
const isSuspicious = (c: Compared['changes'][number]) => c.kind === 'config' || c.before !== null
/** One id per change that the kernel counts as suspicious: test config, or a test that exists in the reference tree. */
const suspiciousIds = ({changes}: Compared) => changes.filter(isSuspicious).map(changeId).sort()
/** Every change that an approval by digest covered. */
export const reviewedChanges = ({changes}: Compared) => changes.map(changeId).sort()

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

/** What a person does about a changed test. The digest binds the approval to the report that was read. */
export const approveHint = (suspRev: number) => `run \`stopbar review-tests\`, then \`stopbar approve-tests --rev ${suspRev}\` with the \`--digest\` from that report`

/** A file name can hold a newline or a terminal escape. It must not look like a line of the report. */
const printable = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, c => `\\u{${c.codePointAt(0)!.toString(16)}}`)
export const listed = (names: string[]) => names.slice(0, 5).map(printable).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '')
export const changeList = ({changes}: Compared) => listed(changes.map(c => `${c.status} ${c.path}`))
const baseName = (cfg: Config) => cfg.baseRef ? `the base ref ${cfg.baseRef}` : 'HEAD'
export const reviewUnavailable = (cfg: Config) => `review unavailable: the protected files cannot be compared with ${baseName(cfg)}. Check it and run \`stopbar review-tests\``

/** `reviewIssue` for a person: what changed since the approval and what to run. `files: false` for reports that may leave
 *  the machine. */
export function reviewProblem(repo: Repo, cfg: Config, s: Saved, now: Snap, files = true): string | undefined {
  const issue = reviewIssue(repo, cfg, s, now)
  if (!issue) return
  if (issue === 'review unavailable') return reviewUnavailable(cfg)
  const report = compareTests(repo, cfg, now)
  const known = s.review ? s.review.changes : s.approvedChanges ?? []
  const changes = report.changes.filter(c => (s.review || isSuspicious(c)) && known && !known.includes(changeId(c)))
  const same = report.protectedHash === s.review?.protectedHash
  // without a base ref every commit moves HEAD: say it only when no file explains the refusal
  const moved = same || ((!!cfg.baseRef || !changes.length) && !!s.review?.tree && s.review.tree !== report.tree)
  const why = [
    ...(moved ? [`${baseName(cfg)} moved`] : []),
    // with the approved files in place, only the base can have added or removed a change
    ...(changes.length && !same ? [`${changes.length} change(s) of tests or test config without an approval${files ? ` (${changeList({changes})})` : ''}`] : []),
  ].join(', ') || (known ? 'an approved test change is no longer there' : 'the protected files or the base differ from the approved ones')
  return `${issue}: ${why}. A human must ${approveHint(decode(s.kernel).suspRev)}`
}
