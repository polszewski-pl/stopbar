// The gates judge the working tree; `git commit` writes the index that git hands to the hook (GIT_INDEX_FILE: also the
// temporary one of `commit -a` and `commit <path>`). A difference is normal for a partial commit, so it is reported, not
// refused. `git status` compares the two with git's own rules for line endings, sparse checkouts and ignored files, so it
// does not see a file marked assume-unchanged or skip-worktree (SECURITY.md, Known limits).
import {git, type Repo} from './repo.ts'

type IndexDiff = {changed: string[]; notCommitted: string[]; notInTree: string[]}

function commitIndexDiff(r: Repo): IndexDiff {
  const out: IndexDiff = {changed: [], notCommitted: [], notInTree: []}
  const text = git(r.root, ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty'])
  for (const entry of text.split('\0')) {
    const y = entry[1], path = entry.slice(3)
    if (!path || y === ' ') continue
    // '?': untracked; 'A': intent to add, which a commit leaves out; 'D': deleted in the working tree only
    ;(y === '?' || y === 'A' ? out.notCommitted : y === 'D' ? out.notInTree : out.changed).push(path)
  }
  return out
}

const SHOWN = 3
/** A name as JSON; control, format and line separator characters (bidi overrides too) are escaped, so they cannot rearrange the text. */
const shown = (path: string) => JSON.stringify(path).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`)
function indexWarning(d: IndexDiff): string | null {
  const line = (label: string, paths: string[]) => paths.length
    ? [`  ${label}: ${paths.slice(0, SHOWN).map(shown).join(', ')}${paths.length > SHOWN ? ` and ${paths.length - SHOWN} more` : ''}`] : []
  const lines = [...line('other content', d.changed), ...line('not in the commit', d.notCommitted), ...line('only in the commit', d.notInTree)]
  if (!lines.length) return null
  return ['WARNING (stopbar): the commit differs from the tree that the gates checked.', ...lines,
    'The build and the tests ran on the working tree, not on this commit. If you did not intend this, stage the rest and run `git commit --amend` after this commit succeeds and before you push.'].join('\n')
}

/** For an allowed commit: the warning and the counts for the event log, both absent when the commit holds what the gates
 *  saw. An index that cannot be compared gives a warning too; it never refuses the commit. */
export function compareCommit(r: Repo): {msg?: string; indexDiffers?: Record<string, number> | 'unknown'} {
  try {
    const d = commitIndexDiff(r), msg = indexWarning(d)
    return msg ? {msg, indexDiffers: {changed: d.changed.length, notCommitted: d.notCommitted.length, notInTree: d.notInTree.length}} : {}
  } catch {
    return {msg: 'WARNING (stopbar): could not compare the commit with the tree that the gates checked. The gates passed.', indexDiffers: 'unknown'}
  }
}
