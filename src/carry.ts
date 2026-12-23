// `stopbar approve-tests --from <worktree>`: a human reuses an approval that a reviewer gave by digest in another
// worktree of the same clone. The digest covers the base ref, its tree and every protected change, so an equal digest
// is the same comparison. An approval by revision alone names no comparison and is never carried.
import {lstatSync, readFileSync} from 'node:fs'
import {basename, relative, resolve} from 'node:path'
import {bindApproval, type Out} from './commands.ts'
import {FailClosed, findRepo, isRepoRoot, type Repo, snapshot} from './repo.ts'
import {commonDirectory} from './repository-policy.ts'
import {changeList, testReview} from './review-tests.ts'
import {type EventEntry, paths, readConfig, readEvents, readState, verifyJournal, withLock} from './store.ts'
import {decode} from './engine.ts'
import {enumerate, resolveEntry} from './worktrees.ts'

const refuse = (msg: string): Out => ({code: 1, msg: 'refused: ' + msg})
const isFile = (path: string) => !!lstatSync(path, {throwIfNoEntry: false})?.isFile()

/** The registered worktree at `path`, other than `target` itself. A lock of `git worktree lock` only prevents its removal. */
function sourceWorktree(target: Repo, path: string): Repo | undefined {
  const common = commonDirectory(target)
  const entry = enumerate(target).find(e => (!e.omit || e.omit === 'locked') && isRepoRoot(e.path, path))
  if (!entry) return
  let source: Repo
  try { source = resolveEntry(entry.path, common) } catch { return }
  return relative(source.stateDir, target.stateDir) ? source : undefined
}

/** The approvals by digest since the last init or reset, without those of 1.6.x, which name no epoch. Undefined: the journal and its state do not agree. */
function approvalsOf(source: Repo): EventEntry[] | undefined {
  const {journalHead, epoch} = readState(source)
  const chain = verifyJournal(readFileSync(paths(source).events), journalHead)
  if (chain.status !== 'ok' || !chain.stateBound || chain.afterStateHead) return
  const log = readEvents(source)
  const start = log.events.findLastIndex(e => e.source === 'human:init' || e.source === 'human:reset')
  return log.events.slice(start + 1).filter(e => e.source === 'human:approve-tests' && e.decision === 'ALLOW' && typeof e.reviewDigest === 'string' && epoch !== undefined && e.epoch === epoch)
}

export function carryApproval(from: string, dir = process.cwd()): Out {
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'].some(k => process.env[k] !== undefined)) {
    throw new FailClosed('approve-tests --from requires a shell without repository path overrides')
  }
  const repo = findRepo(dir)
  const source = sourceWorktree(repo, resolve(from))
  if (!source) return refuse(`no other worktree of this clone at ${from}`)
  // withLock would create the state directory of a worktree that has none
  if (!isFile(paths(source).config) || !isFile(paths(source).state) || !isFile(paths(source).events)) return refuse(`${from} is not initialized`)
  const approvals = withLock(source, () => approvalsOf(source), 5000)
  if (!approvals) return refuse(`the journal of ${from} cannot be verified. Run stopbar doctor there.`)
  return withLock(repo, () => {
    const cfg = readConfig(repo), s = readState(repo), v = decode(s.kernel)
    const report = testReview(repo, cfg, snapshot(repo, {fresh: true}), s.snapshot, v.suspRev)
    if (!report.counted) return refuse('this worktree has changes that are not counted. Run the build and the full tests first.')
    const approval = approvals.findLast(e => e.reviewDigest === report.digest)
    if (!approval) return refuse(`${from} holds no approval of this comparison (digest ${report.digest}). Review the changes here with stopbar review-tests.`)
    const res = bindApproval(repo, s, report, {carriedFrom: {worktree: basename(source.root), entry: approval.hash, ts: approval.ts}})
    return res.code ? res : {...res, msg: `${res.msg}\n  reused from ${from}, approved there on ${approval.ts}: ${changeList(report) || 'no changed tests or test config'}`}
  })
}
