import assert from 'node:assert/strict'
import {chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs'
import {basename, join} from 'node:path'

// J4 owns these small trees. Capture all directories and file bytes, including
// HEAD, refs, index, objects, the worktree and any initial Stopbar state.
type Entry = {mode: number; data?: Buffer}
function tree(root: string) {
  const entries = new Map<string, Entry>()
  function visit(path: string) {
    const file = join(root, path)
    const stat = lstatSync(file), mode = stat.mode & 0o777
    if (stat.isDirectory()) {
      entries.set(path, {mode})
      for (const name of readdirSync(file)) visit(join(path, name))
    } else {
      assert.ok(stat.isFile(), `unsupported J4 fixture entry: ${path}`)
      entries.set(path, {mode, data: readFileSync(file)})
    }
  }
  visit('')
  return entries
}

function describe(root: string) {
  return `${basename(root)} (root=${existsSync(root)}, objects=${existsSync(join(root, '.git', 'objects'))})`
}

function detail(e: unknown, root: string) {
  const err = e as NodeJS.ErrnoException
  return err.code && err.syscall ? `${err.code} ${err.syscall} ${err.path?.replace(root, '<fixture>')}` : err.message
}

export function captureJ4(source: string) {
  let original: Map<string, Entry>
  try { original = tree(source) }
  catch (e) { assert.fail(`J4 capture ${describe(source)}: ${detail(e, source)}`) }

  return (destination: string) => {
    try {
      // Parent directories precede their children. Never merge with a previous
      // fixture, link objects or reopen a live template to create the next case.
      for (const [path, {data, mode}] of original) {
        const file = join(destination, path)
        if (data === undefined) mkdirSync(file)
        else writeFileSync(file, data, {flag: 'wx', mode})
        if ((lstatSync(file).mode & 0o777) !== mode) chmodSync(file, mode)
      }
      const actual = tree(destination)
      assert.equal(actual.size, original.size, 'unexpected entry count')
      for (const [path, expected] of original) {
        const entry = actual.get(path)
        assert.ok(entry && entry.mode === expected.mode, `missing entry or wrong mode: ${path}`)
        assert.ok(expected.data === undefined ? entry.data === undefined : entry.data?.equals(expected.data),
          `wrong entry type or content: ${path}`)
      }
    } catch (e) {
      assert.fail(`J4 copy ${describe(source)} -> ${describe(destination)}: ${detail(e, destination)}`)
    }
    return destination
  }
}
