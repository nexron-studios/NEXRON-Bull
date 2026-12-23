import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { describe, it } from 'node:test'
import type { SshMachines } from '../config.ts'
import { agentdSpawner, watchKeeper } from '../machines.ts'
import type { AgentdProcess } from '../relay.ts'

/** A process that stays until it is killed, whatever it was asked to start. */
const startIdle = ((_program: string, _args: string[], options: object) =>
  spawn(process.execPath, ['-e', 'process.stdin.resume()'], options)) as unknown as typeof spawn

const endOf = (child: AgentdProcess) =>
  new Promise<void>((resolve) => child.once('close', () => resolve()))

describe('agentdSpawner', () => {
  it('should end only the connections to machines that left the list or moved', async () => {
    let machines: SshMachines = new Map([
      ['gone', ['gone', 'line']],
      ['moved', ['10.0.0.1', 'line']],
      ['kept', ['kept', 'line']]
    ])
    const spawner = agentdSpawner('agentd', () => machines, true, startIdle)
    const [own, gone, moved, kept] = [null, 'gone', 'moved', 'kept'].map(spawner.spawnAgentd)
    const ended = Promise.all([endOf(gone), endOf(moved)])

    machines = new Map([
      ['moved', ['10.0.0.2', 'line']],
      ['kept', ['kept', 'line']]
    ])
    spawner.endOutdated()
    await ended

    assert.equal(own.killed, false)
    assert.equal(kept.killed, false)
    assert.throws(() => spawner.spawnAgentd('gone'), /unknown machine gone/)
    own.kill()
    kept.kill()
  })
})

describe('watchKeeper', () => {
  it('should watch a new machine once and stop one that left the list', () => {
    const calls: string[] = []
    const keep = watchKeeper((machine) => {
      calls.push(`start ${machine}`)
      return () => calls.push(`stop ${machine}`)
    })

    keep(new Map([['a', []]]))
    keep(
      new Map([
        ['a', []],
        ['b', []]
      ])
    )
    keep(new Map([['b', []]]))

    assert.deepEqual(calls, ['start a', 'start b', 'stop a'])
  })

  it('should start over with a machine that is reached another way', () => {
    const calls: string[] = []
    const keep = watchKeeper((machine) => {
      calls.push(`start ${machine}`)
      return () => calls.push(`stop ${machine}`)
    })

    keep(new Map([['a', ['10.0.0.1']]]))
    keep(new Map([['a', ['10.0.0.2']]]))

    assert.deepEqual(calls, ['start a', 'stop a', 'start a'])
  })
})
