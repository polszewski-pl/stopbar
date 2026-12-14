// The generated kernel and the proof export are tied to this exact DSL release.
// The runtime pin may omit the npm manifest, so do not read Stopbar's package.json here.
import {readFileSync, statSync} from 'node:fs'
import {findPackageJSON} from 'node:module'
import {fileURLToPath} from 'node:url'

const version = '0.60.0'
const required = 'gdp-wired@' + version
type Check = {status: 'OK' | 'WARN' | 'FAIL'; detail: string}

/** Inspect package metadata before importing kernel.ts (which imports the DSL at module scope).
 * This checks compatibility, not the integrity of a dependency installed by the operator. */
export function verifierCheck(): Check {
  const fix = 'Use a trusted Stopbar installation with ' + required + ' and rerun the command.'
  const missing: Check = {status: 'WARN', detail: 'VERIFIER_MISSING: ' + required + ' is unavailable. ' + fix}
  const broken: Check = {status: 'FAIL', detail: 'VERIFIER_INVALID: cannot read the verifier metadata or entry points. ' + fix}
  let manifest
  try {
    manifest = findPackageJSON('gdp-wired', import.meta.url)
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND' ? missing : broken
  }
  if (!manifest) return missing
  try {
    const pkg: unknown = JSON.parse(readFileSync(manifest, 'utf8'))
    if (!pkg || typeof pkg !== 'object' || !('name' in pkg) || pkg.name !== 'gdp-wired' ||
        !('version' in pkg) || typeof pkg.version !== 'string') return broken
    if (pkg.version !== version) {
      const actual = /^[0-9A-Za-z.+-]{1,80}$/.test(pkg.version) ? pkg.version : 'invalid version'
      return {status: 'FAIL', detail: 'VERIFIER_MISMATCH: found gdp-wired@' + actual + '. ' + fix}
    }
    for (const id of ['gdp-wired', 'gdp-wired/machine', 'gdp-wired/lean']) {
      if (!statSync(fileURLToPath(import.meta.resolve(id))).isFile()) return broken
    }
    return {status: 'OK', detail: required}
  } catch { return broken }
}
