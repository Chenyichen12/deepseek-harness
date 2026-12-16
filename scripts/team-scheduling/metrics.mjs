/**
 * Summarize observed activity using the same session evidence for both checkouts.
 * hotspotNotices counts Lead inbox notices and delivered write_hotspot decisions.
 * A new decision separates two checks even when no task revision has changed.
 */
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const store = fileURLToPath(new URL('../../.artifacts/team-benchmark/', import.meta.url))
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const pathKey = (cwd, path) => {
  const key = relative(cwd, resolve(cwd, path)).replaceAll('\\', '/')
  return process.platform === 'win32' ? key.toLowerCase() : key
}
function writes(name, args) {
  if (['edit','write','multi_edit'].includes(name) && args.file_path) return [args.file_path]
  if (name === 'apply_patch') return [...String(args.patch ?? args.input ?? '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(match => match[1])
  if (!['pwsh', 'bash'].includes(name)) return []
  const command = String(args.command)
  const paths = [...command.matchAll(/(?:Set-Content|Add-Content|Out-File|>>?)\s+(?:-(?:LiteralPath|Path|FilePath)\s+)?['"]?([\w./\\-]+\.js)\b/gi)]
  return paths.map(match => match[1])
}
const active = t => t.status === 'dispatching' || t.status === 'in_progress'
const grants = t => t.writes ?? (t.writeScopes ?? []).map(path => ({ path, type:'directory' }))
const overlap = (a,b) => a.path === b.path || a.type === 'directory' && b.path.startsWith(a.path+'/') || b.type === 'directory' && a.path.startsWith(b.path+'/')
function blocked(t, grantsHeld) {
  return grantsHeld.some(peer => peer.id !== t.id && (
    grants(t).some(a => [...grants(peer), ...peer.reads ?? []].some(b => overlap(a,b))) ||
    (t.reads ?? []).some(a => grants(peer).some(b => overlap(a,b)))
  ))
}
function decisionKind(message) {
  const [block] = message.content
  if (block?.type !== 'text') return
  let value
  try { value = JSON.parse(block.text) } catch (error) {
    if (error instanceof SyntaxError) return
    throw error
  }
  if (typeof value?.event?.kind === 'string') return value.event.kind
}
function summarize(label) {
  if (!/^[a-z0-9_-]+$/i.test(label)) throw new Error('Invalid run label')
  const out = join(store,label)
  const { checkout, scenario, cwd, mode } = read(join(out,'manifest.json'))
  const runtime = read(join(out,'runtime.json'))
  const test = existsSync(join(out,'tests.json')) ? read(join(out,'tests.json')) : {}
  const dir = join(out,'sessions')
  const files = readdirSync(dir,{ recursive:true }).filter(path=>/session(?:\.v\d+)?\.jsonl$/.test(path))
  const sessions = files.map(path => {
    const [header,...events] = readFileSync(join(dir,path),'utf8').trim().split('\n').map(JSON.parse)
    return { header, events }
  })
  const roots = sessions.filter(s => !s.header.parentSession)
  if (roots.length !== 1 || mode !== 'live') throw new Error('Expected one live root')
  const root = roots[0]
  let steps = 0, tokens = 0, usageCount = 0, leadSteps = 0, checks = 0, repeatedChecks = 0
  let staleEdits = 0, shellCalls = 0, failedFileCalls = 0, deniedChanges = 0, escalations = 0, unclosedTurns = 0
  let deniedEdits = 0, hotspotNotices = 0, waitCalls = 0, decisionWaits = 0
  let schedule, runningChecks = 0, repeatedRunningChecks = 0, reviewChecks = 0
  const readsSeen = new Map(), mismatches = [], writesSeen = [], edges = [], models = new Set(), toolErrors = []
  for (const { header, events } of sessions) {
    const lead = header.id === root.header.id
    let start, revision = 0
    const calls = new Map(), queries = new Map()
    for (const { type, time, data } of events) {
      if (type === 'turn/start' && !lead) start = time
      if (type === 'turn/end' && start !== undefined) {
        edges.push([start,1],[time,-1])
        start = undefined
      }
      if (type === 'assistant/message') {
        steps++
        if (lead) leadSteps++
        models.add(data.message.source.model)
        for (const e of data.stream ?? []) {
          if (e.chunk?.type !== 'usage') continue
          const u = e.chunk.usage
          tokens += u.totalTokens ?? (u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0))
          usageCount++
        }
      }
      if (['team/task','team/resource-wait','team/schedule','subagent/catalog','user/message'].includes(type)) revision++
      if (lead && type === 'team/schedule') schedule = data.schedule.status
      if (lead && type === 'user/message' && data.source?.kind === 'team-notice' &&
        /hotspot/i.test(JSON.stringify(data.content))) hotspotNotices++
      if (type === 'tool/call') {
        const { name, callId } = data
        if (lead && name === 'wait_agent') waitCalls++
        if (lead && name === 'team_schedule_wait') decisionWaits++
        let args
        try { args = JSON.parse(data.arguments) } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          continue
        }
        if (lead && ['list_agents','team_task_list','team_task_get','team_schedule_status','team_resource_list','team_resource_get'].includes(name)) {
          checks++
          if (schedule === 'running') runningChecks++
          if (schedule === 'review') reviewChecks++
          const key = name+data.arguments
          if (queries.get(key) === revision) {
            repeatedChecks++
            if (schedule === 'running') repeatedRunningChecks++
          }
          queries.set(key,revision)
        }
        if (['pwsh','bash'].includes(name)) shellCalls++
        if (args?.action === 'escalate' || name === 'team_escalate') escalations++
        calls.set(callId, { start:time, paths:writes(name,args ?? {}), readPath:name === 'read' && args?.file_path, name })
      }
      if (type !== 'tool/result') continue
      const m = data.message
      const call = calls.get(m.toolCallId)
      if (!call) continue
      if (lead && call.name === 'team_schedule_wait' && !m.isError) {
        const kind = decisionKind(m)
        if (kind) revision++
        if (kind === 'write_hotspot') hotspotNotices++
      }
      if (m.isError) {
        const code = data.meta?.error?.code ?? data.meta?.code
        toolErrors.push({tool:call.name, agent:header.id, time, code:typeof code==='string' ? code : null})
      }
      if (call.readPath && !m.isError) {
        const key = JSON.stringify([header.id, pathKey(cwd,call.readPath)])
        const times = readsSeen.get(key) ?? []
        times.push(time)
        readsSeen.set(key,times)
      }
      const result = JSON.stringify(m.content)
      if (m.isError && /TEAM_RESOURCE_CONFLICT|"conflicts"|Coordinate via send_message/i.test(result)) deniedChanges++
      if (m.isError && call.paths.length) {
        failedFileCalls++
        if (/hunk .*does not match|old.string.*not found|old_string.*not found/i.test(result)) {
          mismatches.push({agent:header.id, files:call.paths.map(p=>pathKey(cwd,p)), start:call.start})
        } else if (/modified since|stale|changed since|concurrent modification|newer than/i.test(result)) staleEdits++
      }
      for (const file of new Set(call.paths)) {
        writesSeen.push({file:pathKey(cwd,file),agent:header.id,start:call.start,end:time,error:!!m.isError})
      }
    }
    if (start !== undefined) unclosedTurns++
  }
  let count = 0, peak = 0, area = 0, last = 0
  const timeline = []
  for (const [time,delta] of edges.sort((a,b)=>a[0]-b[0] || a[1]-b[1])) {
    area += count*(time-last)
    last = time
    count += delta
    peak = Math.max(peak,count)
    timeline.push({ms:time-root.header.createdAt,running:count})
  }
  // A rejected patch alone does not establish that a different agent changed its input.
  const interveningWrites = mismatches.filter(m => m.files.some(file => {
    const lastRead = readsSeen.get(JSON.stringify([m.agent,file]))?.findLast(t=>t<=m.start)
    return lastRead !== undefined && writesSeen.some(w=>w.agent!==m.agent && !w.error &&
      w.file===file && w.start>=lastRead && w.end<=m.start)
  })).length
  staleEdits += interveningWrites
  let overlappingWrites = 0
  for (const [i,a] of writesSeen.entries()) {
    for (const b of writesSeen.slice(i+1)) {
      if (a.file === b.file && a.agent !== b.agent && a.start < b.end && b.start < a.end) overlappingWrites++
    }
  }
  const tasks = new Map(), waits = new Set(), blockedIds = new Set()
  let waitMs = 0, since, workerTasks = 0, episodes = 0, peakBlocked = 0
  const contention = []
  for (const { type,time,data } of root.events) {
    if (since !== undefined) waitMs += waits.size*(time-since)
    since = time
    if (!['team/task','team/resource-wait'].includes(type)) continue
    if (type === 'team/resource-wait') { deniedEdits++; continue }
    const t = data.task
    if (!tasks.has(t.id) && t.createdBy && t.createdBy !== root.header.id) workerTasks++
    tasks.set(t.id,t)
    const holders = [...tasks.values()].filter(active)
    for (const task of tasks.values()) {
      const ready = task.status === 'pending' && task.blockedBy.every(id=>tasks.get(id)?.status==='completed')
      if (ready && blocked(task, holders)) {
        if (!waits.has(task.id)) episodes++
        blockedIds.add(task.id)
        waits.add(task.id)
      } else waits.delete(task.id)
    }
    peakBlocked = Math.max(peakBlocked,waits.size)
    contention.push({ms:time-root.header.createdAt,waiting:waits.size})
  }
  const failures = (test.testResults ?? []).filter(s=>s.status==='failed').map(s=>({
    file:relative(join(out,'audit'),s.name),
    assertions:s.assertionResults.filter(a=>a.status==='failed').map(a=>a.fullName),
    suiteError:s.message?.split('\n')[0],
  }))
  const result = {
    toolErrors, failures,
    label, checkout, scenario, models:[...models], ...runtime, schedule, peak,
    meanActive: runtime.elapsedMs ? area/runtime.elapsedMs : null,
    children:sessions.length-1, turns:edges.length/2, unclosedTurns, leadSteps, steps, checks, repeatedChecks,
    waitCalls, decisionWaits, runningChecks, repeatedRunningChecks, reviewChecks,
    tokens:usageCount ? tokens : null, usageCount, tasks:tasks.size, workerTasks, escalations,
    blockedTasks:blockedIds.size, episodes, waitMs, peakBlocked, deniedChanges, deniedEdits, hotspotNotices,
    interveningWrites, patchMismatches:mismatches.length, writes:writesSeen.length, shellCalls, failedFileCalls, staleEdits, overlappingWrites,
    sharedWriteFiles:[...new Set(writesSeen.map(w=>w.file))].filter(f=>new Set(writesSeen.filter(w=>w.file===f).map(w=>w.agent)).size>1),
    failedSuites:test.numFailedTestSuites ?? null,
    passed:test.numPassedTests ?? null, total:test.numTotalTests ?? null, successful:test.success===true && test.numTotalTests>0 && runtime.code===0,
  }
  writeFileSync(join(out,'timeline.json'),JSON.stringify({timeline,contention,writesSeen},null,2)+'\n')
  writeFileSync(join(out,'metrics.json'),JSON.stringify(result,null,2)+'\n')
  return result
}
if (!process.argv[2]) throw new Error('Supply one or more run labels')
for (const label of process.argv.slice(2)) console.log(JSON.stringify(summarize(label)))
