import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstatSync, readFileSync, readdirSync, readlinkSync} from 'node:fs'
import {join} from 'node:path'

// Independent of the wrapper's snapshot and decision. Fixtures live in isolated
// repositories. Do not follow symlinks or include the hook's own private journal.
export function observe(cwd: string) {
  const files = new Map<string, string>()
  function walk(dir: string, prefix: string) {
    for (const name of readdirSync(dir).sort()) {
      if (!prefix && name === '.git') continue
      const path = join(dir, name)
      const key = prefix + name
      const item = lstatSync(path)
      if (item.isSymbolicLink()) files.set(key, 'link:' + readlinkSync(path))
      else if (item.isDirectory()) {
        files.set(key, 'directory')
        walk(path, key + '/')
      } else if (item.isFile()) files.set(key, item.mode + ':' + createHash('sha256').update(readFileSync(path)).digest('hex'))
      else throw new Error('Unsupported fixture entry: ' + key)
    }
  }
  walk(cwd, '')
  // Compare logical index entries rather than the index file's stat cache.
  const git = (...args: string[]) => execFileSync('git', args, {cwd, windowsHide: true}).toString('base64')
  const index = git('ls-files', '--stage', '-z')
  const refs = git('show-ref', '--head')
  const head = readFileSync(join(cwd, '.git', 'HEAD'), 'utf8')
  return {files, index, refs, head}
}
