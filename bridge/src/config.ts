import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AgentdProcess, Machine } from './relay.ts'

/** Bull's data folder, the same one agentd and the desktop app use. */
const APP_FOLDER = '.nexron-chat'
const DEFAULT_PORT = 3060
const MAX_PORT = 65_535
/** An ssh alias from the bridge user's ~/.ssh/config; never something ssh reads as an option. */
const MACHINE_NAME = /^[A-Za-z0-9][\w.-]{0,62}$/

/** The desktop app's own list of machines, with the system its last check found on each. */
const APP_MACHINES_FILE = 'machines.json'

const machineOsList = ['windows', 'macos', 'linux'] as const
export type MachineOs = (typeof machineOsList)[number]
/** What the desktop app assumes of a machine it never checked: every early machine was one. */
const DEFAULT_OS: MachineOs = 'windows'
const UNIX_CONNECT_COMMAND = `sh -c '"$HOME/.nexron-chat/agentd" connect'`
/** The lines of `connect_command` in src-tauri/src/machine_os.rs; why each looks so is there. */
const CONNECT_COMMAND: Record<MachineOs, string> = {
  windows: String.raw`cmd /d /c .nexron-chat\agentd.exe connect`,
  macos: UNIX_CONNECT_COMMAND,
  linux: UNIX_CONNECT_COMMAND
}
/** The same options the Tauri shell gives ssh; see connections.rs for why each is there. */
const SSH_OPTIONS = [
  '-T',
  '-o',
  'BatchMode=yes',
  '-o',
  'ConnectTimeout=10',
  '-o',
  'ServerAliveInterval=15'
]

export interface BridgeConfig {
  port: number
  origins: Set<string>
  /** ssh alias of each other machine and the system it runs */
  machines: ReadonlyMap<string, MachineOs>
  tokenFile: string
  agentd: string
}

const portOf = (value: string | undefined): number => {
  if (value === undefined) return DEFAULT_PORT
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT)
    throw new Error(`BULL_BRIDGE_PORT "${value}" is no port`)
  return port
}

const listOf = (value: string | undefined): string[] =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)

/** Exact origins only (`https://host[:port]`): a typo must not open the socket to every page. */
const originsOf = (value: string | undefined): Set<string> => {
  const origins = listOf(value)
  if (!origins.length)
    throw new Error('BULL_BRIDGE_ORIGINS is empty: name the page that serves Bull')
  for (const origin of origins)
    if (URL.parse(origin)?.origin !== origin)
      throw new Error(`BULL_BRIDGE_ORIGINS: "${origin}" is not an origin like https://host`)
  return new Set(origins)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isMachineOs = (value: unknown): value is MachineOs => machineOsList.some((os) => os === value)

/**
 * The systems in the desktop app's machines.json, by machine name and by ssh host (a name wins).
 * A machine the app never checked is left out, so the bridge's own fallback applies.
 */
export const appSystemsOf = (text: string, file: string): Map<string, MachineOs> => {
  let entries: unknown
  try {
    entries = JSON.parse(text)
  } catch (error) {
    throw new Error(`${file} is not valid JSON`, { cause: error })
  }
  if (!Array.isArray(entries)) throw new Error(`${file} is not a list of machines`)
  const byHost = new Map<string, MachineOs>()
  const byName = new Map<string, MachineOs>()
  for (const entry of entries) {
    if (!isRecord(entry)) throw new Error(`${file} holds a machine that is no object`)
    const { name, host, os } = entry
    if (os === undefined) continue
    if (typeof name !== 'string' || typeof host !== 'string' || !isMachineOs(os))
      throw new Error(`${file}: machine ${JSON.stringify(entry)} is not one Bull wrote`)
    byHost.set(host, os)
    byName.set(name, os)
  }
  return new Map([...byHost, ...byName])
}

const appSystemsAt = (file: string): Map<string, MachineOs> =>
  existsSync(file) ? appSystemsOf(readFileSync(file, 'utf8'), file) : new Map()

/**
 * `alias` or `alias:os` per machine. Without an os the desktop app's list decides (read only
 * then), and Windows when the app does not know the machine either.
 */
export const machinesOf = (
  value: string | undefined,
  readAppSystems: () => ReadonlyMap<string, MachineOs>
): Map<string, MachineOs> => {
  let appSystems: ReadonlyMap<string, MachineOs> | undefined
  const appSystemOf = (machine: string): MachineOs => {
    appSystems ??= readAppSystems()
    return appSystems.get(machine) ?? DEFAULT_OS
  }
  const machines = new Map<string, MachineOs>()
  for (const item of listOf(value)) {
    const [machine, os, ...rest] = item.split(':')
    if (!MACHINE_NAME.test(machine) || rest.length)
      throw new Error(`BULL_BRIDGE_MACHINES: "${item}" is not an ssh alias`)
    if (os !== undefined && !isMachineOs(os))
      throw new Error(`BULL_BRIDGE_MACHINES: "${os}" is not one of ${machineOsList.join(', ')}`)
    machines.set(machine, os ?? appSystemOf(machine))
  }
  return machines
}

export const tokenFileOf = (env: NodeJS.ProcessEnv): string =>
  env.BULL_BRIDGE_TOKENS ?? join(homedir(), APP_FOLDER, 'bridge-tokens')

export const configOf = (env: NodeJS.ProcessEnv): BridgeConfig => ({
  port: portOf(env.BULL_BRIDGE_PORT),
  origins: originsOf(env.BULL_BRIDGE_ORIGINS),
  machines: machinesOf(env.BULL_BRIDGE_MACHINES, () =>
    appSystemsAt(join(homedir(), APP_FOLDER, APP_MACHINES_FILE))
  ),
  tokenFile: tokenFileOf(env),
  // Where the desktop app and the setup assistant install it.
  agentd:
    env.BULL_AGENTD ??
    join(homedir(), APP_FOLDER, process.platform === 'win32' ? 'agentd.exe' : 'agentd')
})

/** Windows' own OpenSSH: Git's ssh.exe, often first on PATH, mangles the remote cmd line. */
const sshProgram = (): string =>
  process.platform === 'win32' && process.env.SystemRoot
    ? join(process.env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe')
    : 'ssh'

/** Program and arguments of the connection to a machine; `null` is the bridge's own. */
export const agentdCommandOf = (
  agentd: string,
  machines: ReadonlyMap<string, MachineOs>,
  machine: Machine
): [string, string[]] => {
  if (machine === null) return [agentd, ['connect']]
  const os = machines.get(machine)
  if (os === undefined) throw new Error(`unknown machine ${machine}`)
  return [sshProgram(), [...SSH_OPTIONS, machine, CONNECT_COMMAND[os]]]
}

/**
 * `agentd connect` for a machine, here or over `ssh -T`. It starts `agentd serve` when none runs
 * and ends once its stdin closes, so a crashed bridge leaves no relay behind.
 */
export const agentdSpawner =
  (agentd: string, machines: ReadonlyMap<string, MachineOs>) =>
  (machine: Machine): AgentdProcess => {
    const [program, args] = agentdCommandOf(agentd, machines, machine)
    return spawn(program, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  }
