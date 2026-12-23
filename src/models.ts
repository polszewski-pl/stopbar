// Probe models that no test pattern covers: a change to them does not need a review.
import {existsSync} from 'node:fs'
import {isAbsolute, join} from 'node:path'
import {isTestConfigPath, isTestPath} from './classify.ts'
import {findRepo} from './repo.ts'
import {readConfig} from './store.ts'

/** Those of `files` (relative to the repository) that exist in it and are not guarded. None without a Stopbar setup. */
export function unguardedModels(dir: string, files: string[]): string[] {
  try {
    const repo = findRepo(dir), {paths} = readConfig(repo)
    return files.filter((f) => !isAbsolute(f) && !f.startsWith('..') && existsSync(join(repo.root, f)) && !isTestPath(f, paths) && !isTestConfigPath(f, paths))
  } catch { return [] }
}
