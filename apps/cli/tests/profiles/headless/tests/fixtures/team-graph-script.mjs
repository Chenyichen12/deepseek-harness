/** Scripted model turns over the profile's real Team, scheduling and filesystem tools. */
import assert from 'node:assert/strict'
import { setTimeout as compute } from 'node:timers/promises'

const file = path => ({ kind: 'path', type: 'file', path })
const left = file('src/left.js')
const right = file('src/right.js')
const index = file('index.js')
const call = (name, args = {}) => ({ name, args })
const create = (subject, reads, writes, parent_task_id) =>
  call('team_task_create', { subject, description: subject, reads, writes, parent_task_id })
const read = target => call('read', { file_path: target.path })
const write = (target, content) => call('write', { file_path: target.path, content })
function number(text) {
  const value = text.match(/ = (\d+)/u)
  assert.ok(value, 'Expected a numeric export')
  return Number(value[1])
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
  const decision = JSON.parse(yield call('team_schedule_wait'))
  assert.equal(decision.status, 'review')
  yield call('team_schedule_finish', { revision: decision.revision })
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
        task_id, action: 'edit', expected_revision: revision, reads: [], writes: [left, right],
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

  async * lead(history) {
    yield create('Publish shared data and aggregate the parts', [file('seed.js'), ...parts], [shared, tail])
    yield call('team_schedule_start', { goal: 'Complete the shared and independent outputs' })
    let decision = JSON.parse(yield call('team_schedule_wait'))
    if (decision.status === 'running') {
      assert.ok(decision.inputPending)
      assert.ok(received(history, 'team-notice', 'Resource hold review'))
      await until(this.published, 'both consumers')
      const graph = JSON.parse(yield call('team_graph', { resource: shared }))
      const owner = graph.tasks.find(task => task.access === 'write')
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
      decision = JSON.parse(yield call('team_schedule_wait'))
    }
    assert.equal(decision.status, 'review')
    yield call('team_schedule_finish', { revision: decision.revision })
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
