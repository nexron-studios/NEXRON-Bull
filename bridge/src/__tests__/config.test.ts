import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { agentdCommandOf, appSystemsOf, machinesOf, type MachineOs } from '../config.ts'

const SSH_OPTIONS = [
  '-T',
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=10',
  '-o',
  'ServerAliveInterval=15'
]
const NO_APP_SYSTEMS = () => new Map<string, MachineOs>()

describe('agentdCommandOf', () => {
  it('should start the local agentd connect for the bridge machine', () => {
    assert.deepEqual(agentdCommandOf('agentd.exe', new Map(), null), ['agentd.exe', ['connect']])
  })

  it('should reach a Windows machine the way the desktop app does', () => {
    const [, args] = agentdCommandOf('agentd.exe', new Map([['main-pc', 'windows']]), 'main-pc')
    assert.deepEqual(args, [
      ...SSH_OPTIONS,
      'main-pc',
      String.raw`cmd /d /c .nexron-chat\agentd.exe connect`
    ])
  })

  it('should reach a Mac or Linux machine through sh', () => {
    const machines = new Map<string, MachineOs>([
      ['mac-mini', 'macos'],
      ['nas', 'linux']
    ])
    const unixLine = `sh -c '"$HOME/.nexron-chat/agentd" connect'`

    assert.deepEqual(agentdCommandOf('agentd', machines, 'mac-mini')[1], [
      ...SSH_OPTIONS,
      'mac-mini',
      unixLine
    ])
    assert.deepEqual(agentdCommandOf('agentd', machines, 'nas')[1], [
      ...SSH_OPTIONS,
      'nas',
      unixLine
    ])
  })

  it('should refuse a machine that is not in its list', () => {
    assert.throws(
      () => agentdCommandOf('agentd.exe', new Map([['main-pc', 'windows']]), 'other'),
      /unknown machine/
    )
  })
})

describe('machinesOf', () => {
  it('should take the system named in the list over the app', () => {
    const machines = machinesOf('mac-mini:macos', () => new Map([['mac-mini', 'linux']]))
    assert.deepEqual([...machines], [['mac-mini', 'macos']])
  })

  it('should ask the app for a machine without a system, then fall back to Windows', () => {
    const machines = machinesOf('nas, main-pc', () => new Map([['nas', 'linux']]))
    assert.deepEqual(
      [...machines],
      [
        ['nas', 'linux'],
        ['main-pc', 'windows']
      ]
    )
  })

  it('should not read the app list when every machine names its system', () => {
    const machines = machinesOf('nas:linux', () => {
      throw new Error('machines.json read')
    })
    assert.deepEqual([...machines], [['nas', 'linux']])
  })

  it('should refuse a system Bull does not know', () => {
    assert.throws(() => machinesOf('box:beos', NO_APP_SYSTEMS), /"beos" is not one of/)
  })

  it('should refuse something that is no ssh alias', () => {
    assert.throws(() => machinesOf('-oProxyCommand=x', NO_APP_SYSTEMS), /is not an ssh alias/)
    assert.throws(() => machinesOf('box:linux:x', NO_APP_SYSTEMS), /is not an ssh alias/)
  })
})

describe('appSystemsOf', () => {
  it('should find a machine by name and by ssh host, the name first', () => {
    const text = JSON.stringify([
      { name: 'Mac', host: 'mac-mini', os: 'macos' },
      { name: 'nas', host: 'nas.local', user: 'jonas', port: 2222, os: 'linux' },
      { name: 'mac-mini', host: '10.0.0.5', os: 'windows' },
      { name: 'old-pc', host: 'old-pc' }
    ])

    const systems = appSystemsOf(text, 'machines.json')

    assert.equal(systems.get('Mac'), 'macos')
    assert.equal(systems.get('nas.local'), 'linux')
    assert.equal(systems.get('mac-mini'), 'windows')
    assert.equal(systems.has('old-pc'), false)
  })

  it('should refuse a file that is no list of machines', () => {
    assert.throws(() => appSystemsOf('{}', 'machines.json'), /is not a list of machines/)
    assert.throws(() => appSystemsOf('[', 'machines.json'), /is not valid JSON/)
  })
})
