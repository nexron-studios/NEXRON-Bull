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
const WINDOWS_LINE = String.raw`cmd /d /c .nexron-chat\agentd.exe connect`
const UNIX_LINE = `sh -c '"$HOME/.nexron-chat/agentd" connect'`
const NO_APP_SYSTEMS = () => new Map<string, MachineOs>()

const remoteLineOf = (
  listed: MachineOs | null,
  appSystems: ReadonlyMap<string, MachineOs> = new Map()
) => agentdCommandOf('agentd', new Map([['box', listed]]), 'box', () => appSystems)[1].at(-1)

describe('agentdCommandOf', () => {
  it('should start the local agentd connect for the bridge machine', () => {
    assert.deepEqual(agentdCommandOf('agentd.exe', new Map(), null, NO_APP_SYSTEMS), [
      'agentd.exe',
      ['connect']
    ])
  })

  it('should reach a Windows machine the way the desktop app does', () => {
    const [, args] = agentdCommandOf(
      'agentd.exe',
      new Map([['main-pc', 'windows']]),
      'main-pc',
      NO_APP_SYSTEMS
    )
    assert.deepEqual(args, [...SSH_OPTIONS, 'main-pc', WINDOWS_LINE])
  })

  it('should reach a Mac or Linux machine through sh', () => {
    assert.equal(remoteLineOf('macos'), UNIX_LINE)
    assert.equal(remoteLineOf('linux'), UNIX_LINE)
  })

  it('should take the system from the list over the app, then the app, then Windows', () => {
    assert.equal(remoteLineOf('windows', new Map([['box', 'linux']])), WINDOWS_LINE)
    assert.equal(remoteLineOf(null, new Map([['box', 'macos']])), UNIX_LINE)
    assert.equal(remoteLineOf(null), WINDOWS_LINE)
  })

  it('should not read the app list for a machine that names its system', () => {
    const [, args] = agentdCommandOf('agentd', new Map([['nas', 'linux']]), 'nas', () => {
      throw new Error('machines.json read')
    })
    assert.equal(args.at(-1), UNIX_LINE)
  })

  it('should refuse a machine that is not in its list', () => {
    assert.throws(
      () =>
        agentdCommandOf('agentd.exe', new Map([['main-pc', 'windows']]), 'other', NO_APP_SYSTEMS),
      /unknown machine/
    )
  })
})

describe('machinesOf', () => {
  it('should read aliases with and without a system', () => {
    assert.deepEqual(
      [...machinesOf('mac-mini:macos, main-pc')],
      [
        ['mac-mini', 'macos'],
        ['main-pc', null]
      ]
    )
  })

  it('should refuse a system Bull does not know', () => {
    assert.throws(() => machinesOf('box:beos'), /"beos" is not one of/)
  })

  it('should refuse something that is no ssh alias', () => {
    assert.throws(() => machinesOf('-oProxyCommand=x'), /is not an ssh alias/)
    assert.throws(() => machinesOf('box:linux:x'), /is not an ssh alias/)
  })

  it('should refuse a machine listed twice', () => {
    assert.throws(() => machinesOf('nas:linux,nas:macos'), /"nas" is listed twice/)
  })
})

describe('appSystemsOf', () => {
  it('should find a machine by ssh host first, then by name', () => {
    const text = JSON.stringify([
      { name: 'Mac', host: 'mac-mini', os: 'macos' },
      { name: 'mac-mini', host: '10.0.0.5', os: 'windows' },
      { name: 'nas', host: 'nas.local', user: 'jonas', os: 'linux' }
    ])

    const systems = appSystemsOf(text, 'machines.json')

    assert.equal(systems.get('mac-mini'), 'macos')
    assert.equal(systems.get('Mac'), 'macos')
    assert.equal(systems.get('nas.local'), 'linux')
    assert.equal(systems.get('nas'), 'linux')
  })

  it('should not take the host of a machine behind another port', () => {
    const text = JSON.stringify([{ name: 'box', host: 'nas.local', port: 2222, os: 'linux' }])
    assert.equal(appSystemsOf(text, 'machines.json').has('nas.local'), false)
  })

  it('should leave out machines the app never checked or this bridge cannot read', () => {
    const text = JSON.stringify([
      { name: 'old-pc', host: 'old-pc' },
      { name: 'freebsd', host: 'freebsd', os: 'freebsd' },
      'garbage',
      { name: 'nas', host: 'nas', os: 'linux' }
    ])
    assert.deepEqual([...appSystemsOf(text, 'machines.json')], [['nas', 'linux']])
  })

  it('should know no machine from a file that is no list of machines', () => {
    assert.equal(appSystemsOf('{}', 'machines.json').size, 0)
    assert.equal(appSystemsOf('[', 'machines.json').size, 0)
  })
})
