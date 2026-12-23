import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  agentdCommandOf,
  appMachinesOf,
  configOf,
  machinesOf,
  sshMachineReader,
  sshMachinesOf,
  type AppMachine,
  type MachineOs
} from '../config.ts'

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

const remoteLineOf = (listed: MachineOs | null, appMachines: AppMachine[] = []) =>
  sshMachinesOf({ machines: new Map([['box', listed]]), hasAppMachines: false }, appMachines)
    .get('box')
    ?.at(-1)

describe('agentdCommandOf', () => {
  it('should start the local agentd connect for the bridge machine', () => {
    assert.deepEqual(agentdCommandOf('agentd.exe', new Map(), null), ['agentd.exe', ['connect']])
  })

  it('should put the ssh options before the machine', () => {
    const [, args] = agentdCommandOf('agentd.exe', new Map([['pc', ['pc', 'line']]]), 'pc')
    assert.deepEqual(args, [...SSH_OPTIONS, 'pc', 'line'])
  })

  it('should refuse a machine that is not in its list', () => {
    assert.throws(
      () => agentdCommandOf('agentd.exe', new Map([['pc', ['pc', 'line']]]), 'other'),
      /unknown machine/
    )
  })
})

describe('sshMachinesOf', () => {
  const APP_MACHINES: AppMachine[] = [
    { name: 'Main PC', host: 'main-pc', os: 'windows' },
    { name: 'nas', host: '10.0.0.5', user: 'admin', port: 2222, os: 'linux' }
  ]

  it('should reach each system the way the desktop app does', () => {
    assert.equal(remoteLineOf('windows'), WINDOWS_LINE)
    assert.equal(remoteLineOf('macos'), UNIX_LINE)
    assert.equal(remoteLineOf('linux'), UNIX_LINE)
  })

  it('should take the system from the list over the app, then the app, then Windows', () => {
    assert.equal(remoteLineOf('windows', [{ name: 'box', host: 'box', os: 'linux' }]), WINDOWS_LINE)
    assert.equal(remoteLineOf(null, [{ name: 'box', host: 'box', os: 'macos' }]), UNIX_LINE)
    assert.equal(remoteLineOf(null), WINDOWS_LINE)
  })

  it('should keep the machines of the app off the phone unless asked for', () => {
    const reached = sshMachinesOf({ machines: new Map(), hasAppMachines: false }, APP_MACHINES)
    assert.equal(reached.size, 0)
  })

  it('should add the machines of the app with their user and port', () => {
    const reached = sshMachinesOf({ machines: new Map(), hasAppMachines: true }, APP_MACHINES)
    assert.deepEqual(
      [...reached],
      [
        ['Main PC', ['main-pc', WINDOWS_LINE]],
        ['nas', ['-p', '2222', 'admin@10.0.0.5', UNIX_LINE]]
      ]
    )
  })

  it('should leave a machine the first list names as it is written there', () => {
    const machines = new Map<string, MachineOs | null>([
      ['main-pc', 'linux'],
      ['nas', null]
    ])
    const reached = sshMachinesOf({ machines, hasAppMachines: true }, APP_MACHINES)
    assert.deepEqual(
      [...reached],
      [
        ['main-pc', ['main-pc', UNIX_LINE]],
        ['nas', ['nas', UNIX_LINE]]
      ]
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

  it('should ask for the machines of the app only with a *', () => {
    const configWith = (machines: string) =>
      configOf({ BULL_BRIDGE_ORIGINS: 'https://bull.example.test', BULL_BRIDGE_MACHINES: machines })
    assert.equal(configWith('nas').hasAppMachines, false)
    assert.equal(configWith('nas,*').hasAppMachines, true)
    assert.deepEqual([...configWith('nas,*').machines.keys()], ['nas'])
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

describe('the systems the app found', () => {
  const lineOf = (alias: string, appMachines: AppMachine[]) =>
    sshMachinesOf({ machines: new Map([[alias, null]]), hasAppMachines: false }, appMachines)
      .get(alias)
      ?.at(-1)

  it('should find a machine by ssh host first, then by name', () => {
    const entries: AppMachine[] = [
      { name: 'Mac', host: 'mac-mini', os: 'macos' },
      { name: 'mac-mini', host: '10.0.0.5', os: 'windows' }
    ]
    assert.equal(lineOf('mac-mini', entries), UNIX_LINE)
    assert.equal(lineOf('Mac', entries), UNIX_LINE)
  })

  it('should not take the host of a machine behind another port', () => {
    const entries: AppMachine[] = [{ name: 'box', host: 'nas.local', port: 2222, os: 'linux' }]
    assert.equal(lineOf('nas.local', entries), WINDOWS_LINE)
  })
})

describe('appMachinesOf', () => {
  it('should keep a machine never checked and leave out what this bridge cannot read', () => {
    const text = JSON.stringify([
      { name: 'old-pc', host: 'old-pc' },
      { name: 'freebsd', host: 'freebsd', os: 'freebsd' },
      'garbage'
    ])
    assert.deepEqual(appMachinesOf(text, 'machines.json'), [{ name: 'old-pc', host: 'old-pc' }])
  })

  it('should leave out anything ssh would read as an option', () => {
    const text = JSON.stringify([
      { name: 'a', host: '-oProxyCommand=x' },
      { name: 'b', host: 'box', user: '-oProxyCommand=x' },
      { name: 'c', host: 'box', port: '22 -o x' }
    ])
    assert.deepEqual(appMachinesOf(text, 'machines.json'), [])
  })

  it('should know no machine from a file that is no list of machines', () => {
    assert.equal(appMachinesOf('{}', 'machines.json'), null)
    assert.equal(appMachinesOf('[', 'machines.json'), null)
  })
})

describe('a machine both lists name', () => {
  const reachedWith = (entry: AppMachine) => [
    ...sshMachinesOf({ machines: new Map([['main-pc', 'windows']]), hasAppMachines: true }, [
      entry
    ]).keys()
  ]

  it('should be reached once, whatever its case or a spelled out port 22', () => {
    assert.deepEqual(reachedWith({ name: 'Main-PC', host: '10.0.0.5' }), ['main-pc'])
    assert.deepEqual(reachedWith({ name: 'Office', host: 'MAIN-PC', port: 22 }), ['main-pc'])
  })

  it('should stay apart from another user on the same host', () => {
    assert.deepEqual(reachedWith({ name: 'admin', host: 'main-pc', user: 'admin' }), [
      'main-pc',
      'admin'
    ])
  })
})

describe('sshMachineReader', () => {
  it('should keep the last list while the file cannot be read', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'bull-machines-'))
    const appMachinesFile = join(folder, 'machines.json')
    const read = sshMachineReader({ machines: new Map(), hasAppMachines: true, appMachinesFile })
    assert.deepEqual([...read().keys()], [])

    await writeFile(appMachinesFile, JSON.stringify([{ name: 'nas', host: 'nas' }]))
    assert.deepEqual([...read().keys()], ['nas'])
    await writeFile(appMachinesFile, '[{ "name": "n')
    assert.deepEqual([...read().keys()], ['nas'])
    await rm(folder, { recursive: true })
    assert.deepEqual([...read().keys()], [])
  })
})
