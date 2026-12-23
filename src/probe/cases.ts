// Saved sequences: the open cases in the output directory of a target and the permanent regressions.
import {createHash} from 'node:crypto'
import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import type {ProbeRun} from './sdk.ts'
import {ProbeError} from './stdio.ts'

export const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

/** Whether two paths name one file or directory: another case, a link or a junction makes the texts differ. */
export function samePath(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true
  try {
    const x = statSync(a, {bigint: true}), y = statSync(b, {bigint: true})
    return x.ino === y.ino && x.dev === y.dev
  } catch { return false }
}

export function readRegression(f: string): ProbeRun {
  let run: ProbeRun | undefined
  try { run = JSON.parse(readFileSync(f, 'utf8'))?.run }
  catch { throw new ProbeError(`cannot read regression JSON: ${f}`) }
  if (!run || !Array.isArray(run.actions) || !Number.isSafeInteger(run.seed)) {
    throw new ProbeError(`invalid regression: ${f} (expected run.seed and run.actions)`)
  }
  return run
}

export function regressionFiles(dir: string): string[] {
  let files: string[]
  try { files = readdirSync(dir) }
  catch { throw new ProbeError(`cannot read regression directory: ${dir}`) }
  const cases = files.filter((f) => f.endsWith('.json') && f !== 'summary.json').sort().map((f) => join(dir, f))
  if (!cases.length) throw new ProbeError(`no regression cases in ${dir}`)
  for (const f of cases) readRegression(f)
  return cases
}

const REPRO = /^repro--?\d+(?:-[a-f0-9]{16})?\.json$/
/** `path` is the model, relative to `root`, and `file` is the same file. Both are null when no file is known.
 *  `code` is the file that --target-file names next to the model of a --cmd target. */
export type CaseOwner = {name: string; path: string | null; file: string | null; code: string | null; root: string}

/** The reproductions of this target that an earlier run left in `out`. They stay open until they pass. A case of
 *  another path is also ours when that file is gone: the model was renamed or moved. */
export function openCases(out: string, owner: CaseOwner, log: (s: string) => void): string[] {
  return readdirSync(out).filter((f) => REPRO.test(f)).sort().map((f) => join(out, f)).filter((f) => {
    let saved: {target?: unknown; targetPath?: unknown; targetCmd?: unknown; modelPath?: unknown}
    try { readRegression(f); saved = JSON.parse(readFileSync(f, 'utf8')) }
    catch { log(`note: ${f} is no readable case. It was not replayed and stays`); return false }
    const path = saved.modelPath ?? (saved.targetCmd === undefined ? saved.targetPath : undefined)
    if (saved.target !== owner.name) {
      // targets share the default directory, so only a renamed target of this model is worth a note
      if (path !== undefined && path === owner.path) log(`note: ${f} belongs to the target ${saved.target} of this model. It was not replayed and stays`)
      return false
    }
    if (owner.path === null || owner.file === null || typeof path !== 'string' || path === owner.path) return true
    const other = resolve(owner.root, path)
    if (!existsSync(other) || samePath(other, owner.file)) return true
    log(`note: ${f} belongs to ${path}, a model of the same name. It was not replayed and stays`)
    return false
  })
}

/** One --cmd model can test several implementations, and a pass of one says nothing about a case of another. The
 *  implementation that a case names with --target-file, when it exists and this run does not name it. */
export function otherCode(file: string, owner: CaseOwner): string | null {
  const saved = JSON.parse(readFileSync(file, 'utf8')) as {targetCmd?: unknown; targetPath?: unknown; modelPath?: unknown}
  if (saved.targetCmd === undefined || typeof saved.targetPath !== 'string' || saved.targetPath === saved.modelPath) return null
  const code = resolve(owner.root, saved.targetPath)
  return existsSync(code) && !(owner.code !== null && samePath(code, owner.code)) ? saved.targetPath : null
}

/** Writes a new case and returns its file name. It never replaces a file: `text` goes to a name with a hash instead. */
export function writeCase(out: string, seed: number, id: string, text: string, plainName: boolean): string {
  const hashed = `repro-${seed}-${sha(id).slice(0, 16)}.json`
  if (plainName) {
    try { writeFileSync(join(out, `repro-${seed}.json`), text, {flag: 'wx'}); return `repro-${seed}.json` }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  }
  writeFileSync(join(out, hashed), text) // the hash covers the sequence, so a file of this name holds the same case
  return hashed
}

/** Moves a case to `dir`. A name that is taken by another case gets a hash, so no file is replaced. */
function moveCase(file: string, dir: string): string {
  const text = readFileSync(file)
  mkdirSync(dir, {recursive: true})
  for (const name of [basename(file), `${basename(file, '.json')}-${sha(text).slice(0, 16)}.json`]) {
    const to = join(dir, name)
    try { writeFileSync(to, text, {flag: 'wx'}) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      if (samePath(to, file)) throw new ProbeError(`${file} is already in ${dir}`)
      if (!readFileSync(to).equals(text)) continue
    }
    rmSync(file, {force: true})
    return to
  }
  throw new ProbeError(`${dir} already holds other files with the names for ${file}`)
}

/** A case that passes leaves the open cases, but its file stays: one pass of an unstable system proves little. */
export const closeCase = (file: string) => moveCase(file, join(dirname(file), 'fixed'))

/** `stopbar probe keep`: a reproduction becomes a permanent regression. */
export function keepCase(file: string, dir: string): string {
  if (!existsSync(file)) throw new ProbeError(`no such case: ${file}`)
  readRegression(file)
  return `kept as ${moveCase(file, dir)}\nReplay it with every run: --regressions ${dir}`
}
