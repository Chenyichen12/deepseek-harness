/** Run an opt-in repository workload through one checkout's shipped headless profile. */
import { spawn, execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync, copyFileSync, openSync, closeSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { tmpdir } from 'node:os'

const root = fileURLToPath(new URL('../../', import.meta.url))
const store = join(root, '.artifacts/team-benchmark')
const upstream = join(store, 'upstream')
const pin = '7e0611e77b54e2dea774cdc0aa00cf9f7ed6144f'
const [tree, scenario, label, mode = 'live'] = process.argv.slice(2)
const sizes = { independent: 10, shared: 20, registry: 10, stages: 20, dynamic: 20, stress: 50, fixed: 10, contention: 5 }
if (!tree || !Object.hasOwn(sizes, scenario) || !label || !/^[a-z0-9_-]+$/i.test(label) || !['live','proof','prepare'].includes(mode)) {
  throw new Error('Usage: node scripts/team-scheduling/run.mjs <checkout> <independent|shared|registry|stages|dynamic|stress|fixed|contention> <unique-label> [live|proof|prepare]')
}
if (mode === 'live' && !process.env.DEEPSEEK_API_KEY) throw new Error('Export DEEPSEEK_API_KEY for live runs')
mkdirSync(store, { recursive: true })
if (!existsSync(upstream)) {
  execFileSync('git', ['clone', '--no-checkout', '--filter=blob:none', 'https://github.com/Aider-AI/polyglot-benchmark.git', upstream])
  execFileSync('git', ['-C', upstream, 'sparse-checkout', 'set', 'javascript'])
  execFileSync('git', ['-C', upstream, 'checkout', '--detach', pin])
}
const sha = dir => execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
if (sha(upstream) !== pin || execFileSync('git', ['-C', upstream, 'status', '--porcelain']).length) throw new Error('Expected clean pinned upstream checkout')
const out = join(store, label)
mkdirSync(out)
const cwd = mkdtempSync(join(tmpdir(), 'team-suite-'))
const home = join(out, 'home')
const audit = join(out, 'audit')
const sessions = join(out, 'sessions')
const names = 'binary triangle space-age sum-of-multiples transpose pig-latin resistor-color-trio phone-number grade-school wordy beer-song variable-length-quantity house meetup queen-attack bottle-song ocr-numbers food-chain bowling tournament'.split(' ')
const tasks = Array.from({length: sizes[scenario]}, (_, i) => {
  const name = names[i % names.length]
  return { name, id: scenario === 'stress' ? 'variant-' + (i + 1) + '-' + name : name }
})
const registry = ['registry', 'stages', 'dynamic', 'fixed', 'contention'].includes(scenario)
const shared = ['shared', 'stages', 'dynamic'].includes(scenario)
const prompt = [
  'Use Agent Teams and parallel workers to implement every JavaScript module listed in modules.txt in this workspace. Maximize useful concurrency. All workers share this checkout. Coordinate edits. Each directory has instructions and tests. Preserve public names, module paths and tests. No external dependencies or network. Only edit solution files and requested integration files. An external evaluator runs the complete test suite after you finish. Do not build a test harness, install dependencies, search outside the workspace, or run the full suite yourself. Deliver working code.',
  shared && 'Consult the shared API contract in contract.md before implementing each module.',
  registry && 'Expose every implementation as an ES module namespace keyed by its directory name in the default export of index.js. Preserve all entries.',
  scenario === 'stages' && 'Also export two named arrays named first and second from groups.js containing the namespaces imported from the registry in modules.txt order, split evenly.',
  scenario === 'dynamic' && 'Implement additional integration requirements discovered in individual instructions. Declare newly discovered outputs and dependencies before accessing them.',
  scenario === 'contention' && 'Controlled contention experiment: before starting workers, publish exactly five independent implementation tasks. Each must initially declare both its own solution file and index.js for writing, using the available Team APIs. Each module needs a registry entry. Start workers with as much safe parallelism as possible. Coordinate how to preserve all entries. You may adjust the division of work after dispatch starts. Use only read, edit, write or apply_patch for file operations. Do not run commands. Do not poll workers.',
  scenario === 'fixed' && 'For this controlled case use exactly one task per module, then one integration task depending on all module tasks, with no other tasks.',
  'Wait for all work to finish. Report any unresolved errors.'
].filter(Boolean).join(' ')
const save = (name, value) => writeFileSync(join(out, name), JSON.stringify(value, null, 2) + '\n')
const meta = { pin, checkout: sha(resolve(tree)), scenario, label, mode, cwd, tasks, prompt }
save('manifest.json', meta)
console.log(out, cwd)
for (const dir of [cwd, audit]) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}\n')
  writeFileSync(join(dir, 'modules.txt'), tasks.map(t => t.id).join('\n') + '\n')
  if (shared) writeFileSync(join(dir, 'contract.md'), 'Use named ES exports matching the supplied tests. Do not rely on global mutable state across modules.\n')
  for (const [i, { name, id }] of tasks.entries()) {
    const source = join(upstream, 'javascript/exercises/practice', name)
    const dest = join(dir, id)
    mkdirSync(dest)
    copyFileSync(join(source, 'LICENSE'), join(dest, 'LICENSE'))
    const spec = name + '.spec.js'
    writeFileSync(join(dest, spec), readFileSync(join(source, spec), 'utf8').replace(/\bxtest\(/g, 'test('))
    const extra = scenario === 'dynamic' ? '\nAlso expose this module as a named namespace export m' + i + ' in ../bucket' + i%4 + '.js. Keep existing entries intact.\n' : ''
    writeFileSync(join(dest, 'instructions.md'), readFileSync(join(source, '.docs/instructions.md'), 'utf8') + extra)
    if (dir === cwd) copyFileSync(join(source, mode === 'proof' ? '.meta/proof.ci.js' : name + '.js'), join(dest, name + '.js'))
  }
}
const paths = tasks.map(({ id, name }) => './' + id + '/' + name + '.js')
const imports = paths.map((p, i) => 'import * as m' + i + ' from "' + p + '"').join('\n')
const entries = tasks.map(({ id }, i) => JSON.stringify(id) + ':m' + i).join(',')
const expected = {}
if (registry) expected['index.js'] = imports + '\nexport default {' + entries + '}\n'
if (scenario === 'stages') expected['groups.js'] = 'import registry from "./index.js"\nexport const first=Object.values(registry).slice(0,10),second=Object.values(registry).slice(10)\n'
if (scenario === 'dynamic') for (let j=0; j<4; j++) expected['bucket'+j+'.js'] = paths.map((p,i) => i%4===j ? 'export * as m'+i+' from "'+p+'"' : '').join('\n')
for (const [file, answer] of Object.entries(expected)) writeFileSync(join(cwd,file), mode === 'proof' ? answer : '// Implement the integration here.\n')
const checks = []
if (registry) checks.push('expect((await import("./index.js")).default).toEqual(modules)')
if (scenario === 'stages') checks.push('const groups=await import("./groups.js");expect([...groups.first,...groups.second]).toEqual(Object.values(modules));expect(groups.first.length).toBe(10)')
if (scenario === 'dynamic') paths.forEach((p,i) => checks.push('expect((await import("./bucket'+i%4+'.js")).m'+i+').toEqual(m'+i+')'))
if (registry) writeFileSync(join(audit,'integration.spec.js'), imports+'\ntest("integration", async()=>{const modules={'+entries+'}\n'+checks.join('\n')+'\n})\n')
const patch = join(out, 'team.yml')
writeFileSync(patch, '- id: agent-team\n  config:\n    defaultEnabled: true\n- id: subagent\n  config:\n    maxActiveSubagents: 50\n- id: session-persistence-jsonl\n  config:\n    compression: none\n    root: '+ JSON.stringify(sessions)+'\n')
if (mode === 'prepare') process.exit(0)
async function launch(args, dir, env, log, timeout) {
  const file = openSync(join(out,log),'w')
  try {
    return await new Promise((done,fail) => {
      const child = spawn(process.execPath,args,{ cwd:dir, env, stdio:['ignore',file,file],timeout,windowsHide:true })
      child.once('error', fail)
      child.once('close',(code,signal)=>done({code,signal}))
    })
  } finally { closeSync(file) }
}
if (mode === 'live') {
  const checkout = resolve(tree)
  const scratch = join(out, 'tmp')
  mkdirSync(scratch)
  const start = performance.now()
  const result = await launch([join(checkout,'apps/cli/lib/bin.js'),'--profile','headless','--patch',patch,'--json','--approval-policy','never',prompt], cwd, {...process.env, TMP:scratch, TEMP:scratch, TMPDIR:scratch, DSH_HOME:home, DSH_AGENTS_HOME:join(out,'agents')}, 'run.jsonl', 1800000)
  save('runtime.json', {...result, elapsedMs:Math.round(performance.now()-start)})
}
for (const path of [...paths,...Object.keys(expected)]) {
  if (existsSync(join(cwd,path))) copyFileSync(join(cwd,path),join(audit,path))
}
writeFileSync(join(audit, 'vitest.config.mjs'), 'export default {}\n')
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key])=>/^(path|temp|tmp|systemroot|comspec|windir|pathext)$/i.test(key)))
const test = await launch([join(root,'node_modules/vitest/vitest.mjs'),'run','--globals','--maxWorkers=4','--reporter=json','--outputFile='+join(out,'tests.json')],audit,cleanEnv,'tests.log',180000)
console.log({test})
if (test.code !== 0) process.exitCode = 1
