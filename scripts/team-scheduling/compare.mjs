/**
 * Opt-in paired real-model comparison. Build both checkouts and export DEEPSEEK_API_KEY first.
 * Run node scripts/team-scheduling/compare.mjs <baseline> <candidate> <prefix> [scenario ...]
 * from the harness root. TEAM_BENCH_LANES controls concurrent scenarios, default one.
 * Use a fresh prefix for a new comparison. Existing complete samples resume without extra calls.
 * Select contention explicitly to start five tasks with the same registry output.
 * Each scenario runs one warm-up and three measured pairs. Session logs stay under
 * .artifacts/team-benchmark. Treat the logs as private and expect model usage charges.
 * This adapts Aider Polyglot JavaScript exercises with repository integration requirements.
 * Results are specific to the chosen lane count and workload, not official Aider scores.
 */
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const store = join(here, '../../.artifacts/team-benchmark')
const [baseline, candidate, prefix, ...selected] = process.argv.slice(2)
if (!prefix || !/^[\w-]+$/.test(prefix)) throw new Error('Supply two built checkouts and a unique run prefix')
const scenarios = ['independent', 'shared', 'registry', 'stages', 'dynamic', 'stress', 'fixed']
if (selected.some(s => s !== 'contention' && !scenarios.includes(s))) throw new Error('Unknown scenario')
const queue = selected.length ? [...new Set(selected)] : scenarios
const lanes = Number(process.env.TEAM_BENCH_LANES ?? 1)
if (!Number.isSafeInteger(lanes) || lanes < 1 || lanes > scenarios.length) throw new Error('Invalid TEAM_BENCH_LANES')
const reports = {}
const median = numbers => numbers.slice().sort((a,b) => a-b)[Math.floor(numbers.length/2)]
const fields = [
  'elapsedMs', 'peak', 'meanActive', 'children', 'leadSteps', 'checks', 'repeatedChecks', 'workerTasks',
  'blockedTasks', 'episodes', 'waitMs', 'escalations', 'staleEdits', 'overlappingWrites', 'failedFileCalls', 'tokens',
  'runningChecks', 'repeatedRunningChecks', 'reviewChecks', 'waitCalls', 'decisionWaits',
  'hotspotNotices', 'patchMismatches', 'interveningWrites',
]
const commit = path => execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim()
const versions = { baseline:commit(baseline), candidate:commit(candidate) }
const json = path => JSON.parse(readFileSync(path, 'utf8'))
function checkpoint(name, data) {
  const file = join(store, prefix+'-'+name+'.json')
  writeFileSync(file+'.tmp', JSON.stringify(data, null, 2)+'\n')
  renameSync(file+'.tmp', file)
}
mkdirSync(store, { recursive:true })
const config = { versions, lanes, scenarios:[...queue] }
const settings = join(store, prefix+'-settings.json')
if (existsSync(settings) && JSON.stringify(json(settings)) !== JSON.stringify(config)) {
  throw new Error('Plan changed. Use a fresh prefix instead of mixing samples.')
}
checkpoint('settings',config)
function execute(script, ...args) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath,[join(here,script), ...args],{ stdio:'inherit', timeout:2100000, windowsHide:true })
    child.once('error', fail)
    child.once('close', done)
  })
}
async function runScenario(scenario) {
  const report = { baseline:{ warmup:null, runs:[] }, candidate:{ warmup:null, runs:[] } }
  reports[scenario] = report
  for (let round=0; round<=3; round++) {
    const order = ['baseline','candidate']
    if (round%2===0) order.reverse()
    for (const version of order) {
      const label = [prefix, scenario, round || 'warmup', version].join('-')
      const dir = join(store,label)
      const tree = version==='baseline' ? baseline : candidate
      if (!existsSync(dir)) {
        if (commit(tree) !== versions[version]) throw new Error('Checkout changed before '+label)
        await execute('run.mjs',tree,scenario,label)
      }
      if (!existsSync(join(dir,'runtime.json')) || !existsSync(join(dir,'tests.json'))) {
        throw new Error('Incomplete sample. Inspect the run before retrying: '+label)
      }
      if (await execute('metrics.mjs',label)!==0) throw new Error('Metrics failed for '+label)
      const result = json(join(dir,'metrics.json'))
      if (result.checkout !== versions[version]) throw new Error('Unexpected checkout for '+label)
      if (round) report[version].runs.push(result)
      else report[version].warmup = result
      checkpoint('comparison', reports)
      if (result.code !== 0 || result.unclosedTurns || !result.usageCount) throw new Error('Check runtime for '+label)
    }
  }
  const samples = Object.values(report).flatMap(s => s.runs)
  if (new Set(samples.map(s=>JSON.stringify(s.models.slice().sort()))).size!==1) throw new Error('Models differ across samples')
  for (const summary of Object.values(report)) {
    summary.medians = Object.fromEntries(fields.map(f => [f,median(summary.runs.map(r=>r[f]))]))
    summary.successes = summary.runs.filter(s=>s.successful).length
  }
  report.speedup = samples.every(s=>s.successful) ? report.baseline.medians.elapsedMs/report.candidate.medians.elapsedMs : null
  checkpoint('comparison', reports)
}
let stopped = false
async function lane() {
  while (queue.length && !stopped) {
    const scenario = queue.shift()
    try { await runScenario(scenario) }
    catch (error) {
      stopped = true
      console.error(scenario, error)
      process.exitCode = 1
    }
  }
}
// Initialize the pinned exercise checkout in a single lane on first use.
if (!existsSync(join(store,'upstream'))) {
  const status = await execute('run.mjs',candidate,queue[0],prefix+'-proof','proof')
  if (status !== 0) throw new Error('Reference answers failed the fixture check')
}
await Promise.all(Array.from({length:lanes},lane))
