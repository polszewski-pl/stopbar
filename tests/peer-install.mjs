// Offline packaging experiment, separate from the published manifest and the normal build.
// Only run this with a trusted npm pack tarball produced by this checkout.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const expected = json(join(root, 'package.json'))
const peer = 'gdp-wired'
const version = expected.dependencies?.[peer] ?? expected.devDependencies?.[peer]
assert.match(version, /^\d+\.\d+\.\d+$/)
const verifier = join(root, 'node_modules', peer)
assert.equal(json(join(verifier, 'package.json')).version, version)
if (process.argv.length !== 3) throw Error('usage: node tests/peer-install.mjs <trusted npm pack .tgz>')
const input = resolve(process.argv[2])
const win = process.platform === 'win32'
const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
if (win && !existsSync(npmCli)) throw Error('Use Node with the bundled npm CLI on Windows')

test('optional peer trial: clean npm ci and isolated npm exec with and without the verifier', t => {
  const temp = mkdtempSync(join(tmpdir(), 'stopbar peer '))
  t.after(() => rmSync(temp, {recursive:true, force:true, maxRetries:10, retryDelay:50}))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|lang|lc_all)$/i.test(key)))
  Object.assign(env,{HOME:temp, USERPROFILE:temp, npm_config_update_notifier:'false',
    npm_config_userconfig:join(temp,'empty.npmrc'), npm_config_globalconfig:join(temp,'global.npmrc')})
  function run(cwd,command,args) {
    const child = spawnSync(command,args,{cwd,env,encoding:'utf8',timeout:180000,windowsHide:true})
    if (child.error) throw child.error
    assert.equal(child.status,0,command+' '+args[0]+' '+child.stderr.slice(-1200))
    return child.stdout.trim()
  }
  function npm(cwd,...args) {
    const options = ['--offline','--ignore-scripts','--no-fund','--no-audit','--cache',join(cwd,'cache')]
    return win ? run(cwd,process.execPath,[npmCli,...options,...args]) : run(cwd,'npm',[...options,...args])
  }
  run(temp,'tar',['-xzf',input])
  const file=join(temp,'package','package.json')
  const meta=json(file)
  assert.equal(meta.name,'stopbar')
  assert.equal(meta.version,expected.version)
  assert.equal(meta.dependencies?.[peer] ?? meta.devDependencies?.[peer],version)
  if (meta.dependencies) delete meta.dependencies[peer]
  meta.private=true
  meta.devDependencies={...meta.devDependencies,[peer]:version}
  meta.peerDependencies={...meta.peerDependencies,[peer]:version}
  meta.peerDependenciesMeta={...meta.peerDependenciesMeta,[peer]:{optional:true}}
  writeFileSync(file, JSON.stringify(meta,null,2)+'\n')
  const trial=join(temp,'trial.tgz')
  run(temp,'tar',['-czf',trial,'package'])
  const verifierFile=npm(temp,'pack','--silent',verifier)
  assert.equal(verifierFile, peer+'-'+version+'.tgz')
  function checkLocation(pkg,full) {
    assert.equal(json(join(pkg,'package.json')).private,true)
    assert.equal(run(pkg,process.execPath,['bin/stopbar.mjs','--version']),meta.version)
    const result=run(pkg,process.execPath,['--input-type=module','-e',[
      "await import('./dist/engine.js')",
      "let available=true",
      "try { import.meta.resolve('gdp-wired/machine') } catch(e) { if(e.code!=='ERR_MODULE_NOT_FOUND')throw e; available=false }",
      "if(available) await import('./dist/kernel.js')",
      "console.log(available)"
    ].join(';')])
    assert.equal(result,String(full))
  }
  for(const full of [false,true]) {
    const label=full?'explicit verifier':'minimal'
    const dir=join(temp,label)
    mkdirSync(dir)
    const packages=[trial,...(full?[join(temp,verifierFile)]:[])]
    const consumer=join(dir,'consumer')
    mkdirSync(consumer)
    writeFileSync(join(consumer,'package.json'),'{"name":"consumer","private":true}')
    npm(consumer,'install',...packages)
    npm(consumer,'ci')
    const lock=json(join(consumer,'package-lock.json'))
    const matches=Object.entries(lock.packages).filter(([key])=>key.endsWith('/'+peer))
    assert.deepEqual(matches.map(([,value])=>value.version),full?[version]:[])
    checkLocation(join(consumer,'node_modules','stopbar'),full)
    t.diagnostic(label+' npm ci OK')
    const isolated=join(dir,'exec')
    mkdirSync(isolated)
    writeFileSync(join(isolated,'package.json'),'{"name":"consumer","private":true}')
    const result=npm(isolated,'exec','--yes',...packages.map(p=>'--package='+p),'--','stopbar','--version')
    assert.equal(result,meta.version)
    const cache=join(isolated,'cache','_npx')
    const dirs=readdirSync(cache)
    assert.equal(dirs.length,1)
    checkLocation(join(cache,dirs[0],'node_modules','stopbar'),full)
    t.diagnostic(label+' npm exec OK')
  }
})
