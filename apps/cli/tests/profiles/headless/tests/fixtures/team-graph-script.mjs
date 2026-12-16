/** Scripted model turns over the profile's real Team, scheduling and filesystem tools. */
import assert from 'node:assert/strict'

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

/** Each Agent advances its own script, including when an idle Agent gets a new assignment. */
export class RepositoryScript {
  scripts = new Map()
  rightWritten = Promise.withResolvers()
  requestedRelease = Promise.withResolvers()
  released = Promise.withResolvers()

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

  /** Select the next tool from the calling session's own history. */
  async step({ messages, sessionId, signal }, result) {
    const release = () => {
      this.rightWritten.resolve()
      this.requestedRelease.resolve()
      this.released.resolve()
    }
    signal?.addEventListener('abort', release, { once: true })
    try {
      let script = this.scripts.get(sessionId)
      if (!script) {
        const assignment = messages.findLast(message => message.source?.kind === 'agent-message')
        const id = assignment?.content.map(block => block.text).join('').match(/task-\d+/u)?.[0]
        script = id ? this.worker(id) : lead()
        this.scripts.set(sessionId, script)
      } else if (messages.findLast(message => message.role === 'tool')?.isError && !result.includes('conflicts')) {
        throw new Error(result)
      }
      const step = await script.next(result)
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
