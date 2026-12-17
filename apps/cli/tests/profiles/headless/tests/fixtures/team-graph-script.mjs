/** Scripted model turns over the profile's real Team, scheduling and filesystem tools. */
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { setTimeout as compute } from 'node:timers/promises'

const file = path => ({ kind: 'path', type: 'file', path })
const left = file('src/left.js')
const right = file('src/right.js')
const index = file('index.js')
const call = (name, args = {}) => ({ name, args })
const create = (subject, reads, writes, parent_task_id, phase) =>
  call('team_task_create', { subject, description: subject, reads, writes, parent_task_id, phase })
const read = target => call('read', { file_path: target.path })
const write = (target, content) => call('write', { file_path: target.path, content })
function number(text) {
  const value = text.match(/ = (\d+)/u)
  assert.ok(value, 'Expected a numeric export')
  return Number(value[1])
}

function decisionAt(text, sequence) {
  const decision = JSON.parse(text)
  assert.equal(decision.inputPending, false)
  if (sequence !== undefined) assert.equal(decision.event.sequence, sequence)
  assert.ok(decision.strategy.action.trim())
  return decision
}

function finish(decision) {
  assert.equal(decision.status, 'review')
  assert.equal(decision.event.kind, 'schedule_review')
  return call('team_schedule_finish', { revision: decision.revision })
}

function* lead() {
  // Publish the consumer first. Only the read and write declarations can order these tasks.
  yield create('Sum the exports', [left, right], [index])
  const directory = { kind: 'path', type: 'directory', path: 'src' }
  for (const name of ['Left', 'Right']) yield create(name, [file('seed.js')], [directory])
  const graph = JSON.parse(yield call('team_graph'))
  assert.equal(graph.summary.ready, 1)
  assert.ok(graph.edges.some(edge => edge.reason === 'serialize'))
  const changes = graph.tasks.filter(task => task.id !== 'task-1').map(task => ({
    task_id: task.id, expected_revision: task.revision, writes: [task.id === 'task-2' ? left : right],
  }))
  const preview = JSON.parse(yield call('team_graph_plan', { changes }))
  assert.equal(preview.applied, false)
  assert.equal(preview.before.ready, 1)
  assert.equal(preview.after.ready, 2)
  const applied = JSON.parse(yield call('team_graph_plan', { changes, apply: true }))
  assert.equal(applied.applied, true)
  assert.deepEqual(applied.after, preview.after)
  yield call('team_schedule_start', { goal: 'Build and check index.js' })
  yield finish(decisionAt(yield call('team_schedule_wait'), 1))
  return 'TEAM_GRAPH_OK'
}

/** Each assignment has a private turn history, including when an idle Agent is reused. */
class TeamScript {
  scripts = new Map()
  gates = new Set()

  gate() {
    const gate = Promise.withResolvers()
    this.gates.add(gate)
    return gate
  }

  async step({ messages, sessionId, signal }, result) {
    const release = () => { for (const gate of this.gates) gate.resolve() }
    signal?.addEventListener('abort', release, { once: true })
    try {
      signal?.throwIfAborted()
      let turn = this.scripts.get(sessionId)
      if (!turn) {
        const assignment = messages.findLast(message => message.source?.kind === 'agent-message')
        const id = assignment?.content.map(block => block.text).join('').match(/task-\d+/u)?.[0]
        const history = { messages }
        turn = { history, script: id ? this.worker(id, history) : this.lead(history) }
        this.scripts.set(sessionId, turn)
      } else if (messages.findLast(message => message.role === 'tool')?.isError && !result.includes('conflicts')) {
        throw new Error(result)
      }
      turn.history.messages = messages
      turn.history.signal = signal
      const step = await turn.script.next(result)
      signal?.throwIfAborted()
      if (step.done) this.scripts.delete(sessionId)
      return step
    } catch (error) {
      release()
      throw error
    } finally {
      signal?.removeEventListener('abort', release)
    }
  }
}

/** The only slot must pass from a blocked reader to its newly discovered producer and back. */
export class SuspendedReadScript extends TeamScript {
  input = file('input.txt')
  output = file('output.txt')

  async * lead() {
    yield create('Double the generated number', [], [this.output])
    yield call('team_schedule_start', { goal: 'Publish the doubled value in output.txt' })
    yield finish(decisionAt(yield call('team_schedule_wait'), 1))
    return 'TEAM_SUSPENDED_READ_OK'
  }

  * worker(task_id) {
    const lookup = call('team_task_get', { task_id })
    const initial = JSON.parse(yield lookup)
    if (task_id === 'task-1') {
      assert.deepEqual(initial.reads ?? [], [])
      yield create('Generate the number', [], [this.input], task_id)
      const edit = JSON.parse(yield call('team_task_update', {
        action: 'edit', task_id, expected_revision: initial.revision, reads: [this.input],
      }))
      assert.deepEqual(edit.reads, [this.input])
      assert.equal(edit.revision, initial.revision + 1)
      const value = number(yield read(this.input))
      yield write(this.output, 'result = ' + (2 * value) + '\n')
    } else {
      assert.equal(task_id, 'task-2')
      yield write(this.input, 'seed = 21\n')
    }
    const latest = JSON.parse(yield lookup)
    if (task_id === 'task-1') {
      assert.ok(latest.revision > initial.revision)
      assert.ok(latest.reads.some(read => read.path === this.input.path))
    }
    yield call('team_task_update', { task_id, action: 'complete', expected_revision: latest.revision })
    return 'Done'
  }
}

/** Both readers must consume the first file before the second writer replaces it in place. */
export class VersionedReadScript extends TeamScript {
  counter = file('counter.txt')
  receipt = file('observed.txt')
  readers = new Set()
  bothRead = this.gate()
  observed = this.gate()

  async * lead() {
    yield write(this.receipt, 'unassigned = 0\n')
    const first = JSON.parse(yield create('Initialize counter', [], [this.counter]))
    const fromFirst = { ...this.counter, producer: first.id }
    const v1 = { ...this.counter, version: 1 }
    yield create('Increment counter', [v1], [this.counter])
    yield create('Read the initial producer', [fromFirst], [])
    yield create('Read version one and hold the receipt path', [v1], [this.receipt])
    yield create('Read the latest counter', [this.counter], [])
    yield call('team_schedule_start', { goal: 'Read the original and incremented counter values' })
    const review = decisionAt(yield call('team_schedule_wait'), 1)
    const head = JSON.parse(yield call('team_resource_get', { id: 'path:counter.txt' }))
    assert.equal(head.version, 2)
    assert.equal(head.lastWriterTaskId, 'task-2')
    assert.equal(head.previousWriterTaskId, first.id)
    const receipt = JSON.parse(yield call('team_resource_get', { id: 'path:observed.txt' }))
    assert.equal(receipt.version, 1)
    assert.equal(receipt.lastWriterTaskId, 'task-3')
    yield finish(review)
    return 'TEAM_VERSIONED_READS_OK'
  }

  async * worker(task_id) {
    const lookup = call('team_task_get', { task_id })
    const { revision } = JSON.parse(yield lookup)
    let value = 7
    if (task_id === 'task-1') {
      yield write(this.counter, 'counter = 7\n')
    } else {
      value = number(yield read(this.counter))
      assert.equal(value, task_id === 'task-5' ? 8 : 7)
      if (task_id === 'task-2') {
        value++
        yield write(this.counter, 'counter = ' + value + '\n')
      } else if (task_id === 'task-3' || task_id === 'task-4') {
        this.readers.add(task_id)
        if (this.readers.size === 2) this.bothRead.resolve()
        await until(this.bothRead, 'both readers of the original counter')
        if (task_id === 'task-3') {
          // Deliberately skip the suggested edit while another worker holds the path.
          assert.equal(number(yield read(this.receipt)), 0)
          yield write(this.receipt, 'observed = ' + value + '\n')
          const latest = JSON.parse(yield lookup)
          assert.equal(latest.revision, revision)
          assert.deepEqual(latest.writes ?? [], [])
          assert.deepEqual(latest.reads, [{ ...this.counter, producer: 'task-1' }])
          this.observed.resolve()
        } else {
          await until(this.observed, 'unrequested file operations')
        }
      } else if (task_id === 'task-5') {
        assert.match(yield call('glob', { pattern: '*.txt' }), /observed\.txt/u)
        assert.match(yield call('grep', { path: this.receipt.path, pattern: 'observed' }), /observed = 7/u)
        const latest = JSON.parse(yield lookup)
        assert.deepEqual(latest.reads, [this.counter])
        assert.equal(latest.revision, revision)
      }
    }
    yield call('team_task_update', { task_id, action: 'complete', expected_revision: revision, output: String(value) })
    return 'Done'
  }
}

/** A witness can only start if a pending two-file patch has released the second slot. */
export class SuspendedPatchScript extends TeamScript {
  checked = this.gate()
  held = file('held.txt')
  free = file('free.txt')

  async * lead() {
    yield create('Reserve one destination', [], [this.held])
    yield create('Publish two files together', [], [])
    yield call('team_schedule_start', { goal: 'Move the published file to final.txt' })
    const review = decisionAt(yield call('team_schedule_wait'), 1)
    for (const path of ['free.txt', 'held.txt']) {
      const row = JSON.parse(yield call('team_resource_get', { id: 'path:' + path }))
      assert.equal(row.version, 2)
      assert.equal(row.deleted, true)
      assert.equal(row.lastWriterTaskId, 'task-2')
    }
    yield finish(review)
    return 'TEAM_SUSPENDED_PATCH_OK'
  }

  async * worker(task_id) {
    const lookup = call('team_task_get', { task_id })
    let { revision } = JSON.parse(yield lookup)
    if (task_id === 'task-1') {
      await until(this.checked, 'inspection of the pending patch')
    } else if (task_id === 'task-2') {
      yield create('Observe the pending change', [], [], task_id)
      const request = writes => call('team_task_update', { action: 'edit', task_id, expected_revision: revision, writes })
      const grant = JSON.parse(yield request([this.free, this.held]))
      assert.deepEqual(grant.writes, [this.free, this.held])
      revision = grant.revision
      yield call('apply_patch', { input: [
        '*** Begin Patch', '*** Add File: free.txt', '+temporary', '*** Add File: held.txt', '+initial', '*** End Patch',
      ].join('\n') })
      revision = JSON.parse(yield request([this.free, this.held, file('final.txt')])).revision
      yield call('apply_patch', { input: [
        '*** Begin Patch', '*** Delete File: free.txt', '*** Update File: held.txt', '*** Move to: final.txt',
        '@@', '-initial', '+published', '*** End Patch',
      ].join('\n') })
    } else {
      assert.equal(task_id, 'task-3')
      const waiting = JSON.parse(yield call('team_task_get', { task_id: 'task-2' }))
      assert.equal(waiting.suspended, true)
      assert.deepEqual(waiting.writes ?? [], [])
      assert.deepEqual(waiting.requestedAccess.writes, [this.free, this.held])
      // The worker has requested both outputs and has not started the patch.
      assert.deepEqual((await readdir(process.cwd())).filter(name => name.endsWith('.txt')), [])
      this.checked.resolve()
    }
    yield call('team_task_update', { task_id, action: 'complete', expected_revision: revision, output: 'Done' })
    return 'Done'
  }
}

/** A pair of producers renegotiates overlapping writes while a consumer waits. */
export class RepositoryScript extends TeamScript {
  lead = lead
  rightWritten = this.gate()
  requestedRelease = this.gate()
  released = this.gate()

  async * worker(task_id) {
    let { revision } = JSON.parse(yield call('team_task_get', { task_id }))
    const complete = () => call('team_task_update', { task_id, expected_revision: revision, action: 'complete' })
    if (task_id === 'task-1') {
      const sum = number(yield read(left)) + number(yield read(right))
      yield write(index, 'export const sum = ' + sum + '\n')
    } else if (task_id === 'task-4') {
      assert.equal(number(yield read(index)), 22)
    } else {
      const seed = number(yield read(file('seed.js')))
      if (task_id === 'task-3') {
        yield write(right, 'export const right = ' + (seed + 1) + '\n')
        this.rightWritten.resolve()
        await this.requestedRelease.promise
        yield complete()
        this.released.resolve()
        return 'Right complete'
      }
      assert.equal(task_id, 'task-2')
      yield write(left, 'export const left = ' + (seed * 2) + '\n')
      yield create('Check the sum', [index], [], task_id)
      await this.rightWritten.promise
      const expand = call('team_task_update', {
        task_id, action: 'edit', expected_revision: revision, reads: [], writes: [left, right], wait_for_resources: false,
      })
      assert.match(yield expand, /conflicts/u)
      const graph = JSON.parse(yield call('team_graph', { resource: right }))
      const waiting = graph.tasks.find(task => task.id === task_id)
      assert.equal(waiting.request, 'write')
      assert.equal(waiting.access, undefined)
      assert.ok(graph.edges.some(edge => edge.from === 'task-3' && edge.to === task_id && edge.reason === 'request'))
      const peer = graph.tasks.find(task => task.access === 'write')
      const handoff = JSON.parse(yield call('team_graph_plan', { changes: [{
        task_id: peer.id, expected_revision: peer.revision, keep_running: true, writes: [],
      }] }))
      assert.deepEqual(handoff.gainedReady, [])
      assert.deepEqual(handoff.retryableEdits, [task_id])
      assert.deepEqual(handoff.reblockedEdits, [])
      yield call('send_message', { agent: peer.owner, message: 'Finish right.js so I can verify it.' })
      this.requestedRelease.resolve()
      await this.released.promise
      revision = JSON.parse(yield expand).revision
      const updated = JSON.parse(yield call('team_graph', { resource: right }))
      const holder = updated.tasks.find(task => task.id === task_id)
      assert.equal(holder.access, 'write')
      assert.equal(holder.request, undefined)
      assert.ok(updated.edges.some(edge => edge.from === task_id && edge.to === 'task-1' && edge.toAccess === 'read'))
      const value = number(yield read(right))
      yield write(right, 'export const right = ' + value + ' // verified\n')
    }
    yield complete()
    return 'Done'
  }
}

const shared = file('shared.js')
const tail = file('tail.js')
const parts = Array.from({ length: 4 }, (_, i) => file('inputs/part-' + i + '.js'))
const releaseRequest = 'Release shared.js if ready. Keep tail.js until finished.'

function received(history, source, text) {
  return history.messages.some(message => message.source?.kind === source &&
    message.content.some(block => block.type === 'text' && block.text.includes(text)))
}

async function until(gate, label) {
  let timer
  try {
    await Promise.race([gate.promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for ' + label)), 10_000)
    })])
  } finally {
    clearTimeout(timer)
  }
}

/** Replace the legacy pipeline while the original producer retains its grant. */
export class ReplanScript extends TeamScript {
  bothStarted = this.gate()
  assembled = this.gate()
  producers = 0
  seed = file('seed.js')

  async * lead() {
    yield create('Archive the seed', [this.seed], [shared])
    const consumer = JSON.parse(yield create('Legacy summary', [shared], [file('legacy.js')], undefined, 'legacy'))
    const stale = JSON.parse(yield create('Legacy copy', [shared], [file('obsolete.js')]))
    yield call('team_schedule_start', { goal: 'Archive and summarize the seed', plan: ['inspect', 'legacy'] })
    const { event } = decisionAt(yield call('team_schedule_wait'), 1)
    assert.equal(event.kind, 'milestone_completed')
    assert.equal(event.milestone, 'inspect')
    assert.equal(JSON.parse(yield call('team_schedule_pause')).status, 'paused')
    yield call('team_task_update', { task_id: stale.id, expected_revision: stale.revision, action: 'delete' })
    const edited = JSON.parse(yield call('team_task_update', {
      task_id: consumer.id, expected_revision: consumer.revision, action: 'edit', subject: 'Combine modules', phase: 'assemble',
    }))
    yield create('Increment the seed', [this.seed], [right], undefined, 'split')
    const graph = JSON.parse(yield call('team_graph'))
    const module = graph.tasks.find(task => task.id === 'task-4')
    assert.equal(module.status, 'pending')
    for (const id of [module.id, edited.id]) {
      assert.ok(graph.edges.some(edge => edge.from === 'task-1' && edge.to === id && edge.resource === 'path:shared.js'))
    }
    const changes = [
      { task_id: module.id, expected_revision: module.revision, reads: [this.seed], writes: [left], description: 'Double the seed' },
      { task_id: edited.id, expected_revision: edited.revision, reads: [left, right], writes: [index], description: 'Sum the two exports' },
    ]
    const preview = JSON.parse(yield call('team_graph_plan', { changes }))
    assert.equal(preview.applied, false)
    assert.equal(preview.before.running, 1)
    assert.ok(preview.before.ready < preview.after.ready)
    assert.equal(preview.after.ready, 2)
    assert.ok(preview.gainedReady.includes(module.id))
    const applied = JSON.parse(yield call('team_graph_plan', { changes, apply: true }))
    assert.deepEqual(applied, { ...preview, applied: true })
    const plan = ['split', 'assemble']
    const resumed = JSON.parse(yield call('team_schedule_resume', { plan }))
    assert.deepEqual(resumed.plan, plan)
    for (const milestone of plan) {
      const next = decisionAt(yield call('team_schedule_wait'))
      assert.equal(next.event.kind, 'milestone_completed')
      assert.equal(next.event.milestone, milestone)
    }
    const review = decisionAt(yield call('team_schedule_wait'))
    assert.equal(number(yield read(index)), 22)
    yield finish(review)
    return 'TEAM_REPLAN_OK'
  }

  async * worker(task_id, { messages }) {
    const context = messages.findLast(message => message.source?.kind === 'runtime-context')
    const line = context?.content.flatMap(block => block.text?.split('\n') ?? []).find(text => text.startsWith('Team grant '))
    const grant = line && JSON.parse(line.slice('Team grant '.length))
    const revision = grant?.task_id === task_id
      ? grant.expected_revision
      : JSON.parse(yield call('team_task_get', { task_id })).revision
    if (task_id === 'task-2') {
      const sum = number(yield read(left)) + number(yield read(right))
      yield write(index, 'export const sum = ' + sum + '\n')
      this.assembled.resolve()
    } else {
      const value = number(yield read(this.seed))
      if (task_id === 'task-1') {
        yield create('Build modules', [shared], [{ kind: 'path', type: 'directory', path: 'src' }], task_id, 'split')
        yield create('Check seed', [this.seed], [], task_id, 'inspect')
        await until(this.assembled, 'assembly independent of the archive')
        yield write(shared, 'export const archived = ' + value + '\n')
      } else if (task_id === 'task-5') {
        assert.equal(value, 7)
      } else {
        assert.ok(task_id === 'task-4' || task_id === 'task-6')
        if (++this.producers === 2) this.bothStarted.resolve()
        await until(this.bothStarted, 'both independent producers')
        if (task_id === 'task-4') yield write(left, 'export const left = ' + (value * 2) + '\n')
        else yield write(right, 'export const right = ' + (value + 1) + '\n')
      }
    }
    yield call('team_task_update', { task_id, expected_revision: revision, action: 'complete' })
    return 'Done'
  }
}

/** Three readers escalate in a different order from task creation while the writer retains its grant. */
export class DecisionScript extends TeamScript {
  waitStarted = this.gate()
  writerReady = this.gate()
  handlingFirst = this.gate()
  secondQueued = this.gate()
  backlog = this.gate()
  released = this.gate()

  async * lead() {
    yield create('Publish a value', [], [shared])
    for (const label of ['A', 'B', 'C']) yield create('Verify ' + label, [], [])
    yield call('team_schedule_start', { goal: 'Publish and verify the value' })
    const first = decisionAt(yield call('team_schedule_wait'), 1)
    assert.equal(first.event.kind, 'worker_escalation')
    assert.equal(first.event.taskId, 'task-3')
    this.handlingFirst.resolve()
    // Both later reports arrive before the Lead asks for another decision.
    await until(this.backlog, 'the two queued escalations')
    const graph = JSON.parse(yield call('team_graph', { resource: shared }))
    assert.equal(graph.edges.filter(edge => edge.reason === 'request').length, 3)
    const second = decisionAt(yield call('team_schedule_wait'), 2)
    const third = decisionAt(yield call('team_schedule_wait'), 3)
    assert.deepEqual([second.event.taskId, third.event.taskId], ['task-4', 'task-2'])
    const writer = graph.tasks.find(task => task.access === 'write')
    for (const { status, event } of [first, second, third]) {
      assert.equal(status, 'running')
      assert.equal(event.kind, 'worker_escalation')
      assert.equal(event.reason, 'Access needed by ' + event.taskId)
      assert.deepEqual(event.conflicts.map(c => c.taskId), [writer.id])
    }
    yield call('send_message', { agent: writer.owner, message: 'Publish the verified value.' })
    yield finish(decisionAt(yield call('team_schedule_wait'), 4))
    return 'TEAM_FIFO_OK'
  }

  async * worker(task_id, history) {
    let { revision } = JSON.parse(yield call('team_task_get', { task_id }))
    if (task_id === 'task-1') {
      yield write(shared, 'export const shared = 7\n')
      this.writerReady.resolve()
      yield call('wait_agent', { timeout_ms: 10000 })
      assert.ok(received(history, 'agent-message', 'Publish the verified value.'))
    } else {
      await until(this.writerReady, 'the granted writer')
      await until(this.waitStarted, 'the first Lead wait')
      if (task_id === 'task-3') {
        revision = JSON.parse(yield call('team_task_update', {
          task_id, action: 'edit', expected_revision: revision, description: 'Identified the input to verify',
        })).revision
      }
      const request = call('team_task_update', {
        task_id, action: 'edit', expected_revision: revision, reads: [shared], wait_for_resources: false,
      })
      assert.match(yield request, /conflicts/u)
      const report = call('team_task_update', {
        task_id, action: 'escalate', expected_revision: revision, description: 'Access needed by ' + task_id,
      })
      if (task_id === 'task-3') {
        yield report
      } else if (task_id === 'task-4') {
        await until(this.handlingFirst, 'the first decision')
        yield report
        yield report
        this.secondQueued.resolve()
      } else {
        assert.equal(task_id, 'task-2')
        await until(this.secondQueued, 'the second escalation')
        yield report
        this.backlog.resolve()
      }
      await until(this.released, 'the write release')
      revision = JSON.parse(yield request).revision
      assert.equal(number(yield read(shared)), 7)
    }
    yield call('team_task_update', { task_id, expected_revision: revision, action: 'complete' })
    if (task_id === 'task-1') this.released.resolve()
    return 'Done'
  }
}

/** The same owner publishes two consumers in each variant of the shared file handoff. */
export class HoldReviewScript extends TeamScript {
  published = this.gate()
  advice = this.gate()

  constructor({ synchronizeReview, workMs, proactive }) {
    super()
    this.synchronizeReview = synchronizeReview
    this.proactive = proactive
    this.workMs = workMs
  }

  async * lead() {
    yield create('Publish shared data and aggregate the parts', [file('seed.js'), ...parts], [shared, tail])
    yield call('team_schedule_start', { goal: 'Complete the shared and independent outputs' })
    let decision = decisionAt(yield call('team_schedule_wait'), 1)
    if (decision.status === 'running') {
      assert.equal(decision.event.kind, 'resource_hold_review')
      assert.equal(decision.event.hold.resource, 'path:shared.js')
      assert.ok(decision.event.hold.waiting > 0)
      await until(this.published, 'both consumers')
      const graph = JSON.parse(yield call('team_graph', { resource: shared }))
      const owner = graph.tasks.find(task => task.access === 'write')
      assert.equal(owner.id, decision.event.taskId)
      assert.equal(owner.hold.resource, 'path:shared.js')
      assert.equal(owner.hold.waiting, 2)
      assert.ok(owner.hold.reviewed)
      const preview = JSON.parse(yield call('team_graph_plan', { changes: [{
        task_id: owner.id, expected_revision: owner.revision, keep_running: true, writes: [tail],
      }] }))
      assert.equal(preview.applied, false)
      assert.equal(preview.after.running, 1)
      assert.deepEqual(preview.gainedReady.sort(), ['task-2', 'task-3'])
      yield call('send_message', { agent: owner.owner, message: releaseRequest })
      this.advice.resolve()
      decision = decisionAt(yield call('team_schedule_wait'), 2)
    }
    yield finish(decision)
    return 'TEAM_HOLD_OK'
  }

  async * worker(task_id, history) {
    let { revision } = JSON.parse(yield call('team_task_get', { task_id }))
    if (task_id === 'task-1') {
      const publish = () => call('team_task_update', {
        action: 'edit', task_id, expected_revision: revision, writes: [tail], output: 'Published shared.js',
      })
      const seed = number(yield read(file('seed.js')))
      yield write(shared, 'export const shared = ' + seed + '\n')
      if (this.proactive) revision = JSON.parse(yield publish()).revision
      yield create('Double the value', [shared], [left], task_id)
      yield create('Increment the value', [shared], [right], task_id)
      this.published.resolve()
      let sum = 0
      let released = this.proactive
      for (const [i, part] of parts.entries()) {
        if (this.synchronizeReview && i === 2) await until(this.advice, 'the Lead release request')
        sum += number(yield read(part))
        if (!released && received(history, 'agent-message', releaseRequest)) {
          revision = JSON.parse(yield publish()).revision
          released = true
        }
        await compute(this.workMs / parts.length, undefined, { signal: history.signal })
      }
      yield write(tail, 'export const sum = ' + sum + '\n')
    } else {
      const value = number(yield read(shared))
      await compute(this.workMs, undefined, { signal: history.signal })
      if (task_id === 'task-2') yield write(left, 'export const left = ' + (value * 2) + '\n')
      else {
        assert.equal(task_id, 'task-3')
        yield write(right, 'export const right = ' + (value + 1) + '\n')
      }
    }
    yield call('team_task_update', { task_id, expected_revision: revision, action: 'complete' })
    return 'Done'
  }
}
