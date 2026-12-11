import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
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
const VAPID_FILE = 'bridge-vapid.json'
const PUSH_FILE = 'bridge-push.json'
/** The contact the push services see in the VAPID token: the project, no person's address. */
const DEFAULT_PUSH_SUBJECT = 'https://github.com/nexron-studios/NEXRON-Bull'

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
  /** ssh alias of each other machine and the system it runs, `null` when the list did not say */
  machines: ReadonlyMap<string, MachineOs | null>
  appMachinesFile: string
  tokenFile: string
  /** The bridge's VAPID key pair, made on the first start */
  vapidFile: string
  /** The devices' push subscriptions */
  pushFile: string
  pushSubject: string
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

/** An entry of the desktop app's machines.json whose system the app found (`MachineEntry`). */
interface CheckedMachine {
  name: string
  host: string
  port?: unknown
  os: MachineOs
}

const isCheckedMachine = (value: unknown): value is CheckedMachine =>
  isRecord(value) &&
  typeof value.name === 'string' &&
  typeof value.host === 'string' &&
  isMachineOs(value.os)

/**
 * The systems in the desktop app's machines.json, by ssh host and then by machine name. A host
 * counts only without a port of its own: `ssh <host>` from the bridge reaches port 22, which may
 * be another system. Entries the app never checked, or that this bridge cannot read (a newer app),
 * are left out: the fallback then applies to them, and every other machine still works.
 */
export const appSystemsOf = (text: string, file: string): Map<string, MachineOs> => {
  let entries: unknown
  try {
    entries = JSON.parse(text)
  } catch (error) {
    console.warn(`bull-bridge: ${file} is not valid JSON:`, error)
    return new Map()
  }
  if (!Array.isArray(entries)) {
    console.warn(`bull-bridge: ${file} is not a list of machines`)
    return new Map()
  }
  const byHost = new Map<string, MachineOs>()
  const byName = new Map<string, MachineOs>()
  for (const entry of entries) {
    // Never checked by the app: the fallback decides.
    if (isRecord(entry) && entry.os === undefined) continue
    if (!isCheckedMachine(entry)) {
      console.warn(`bull-bridge: ${file}: skipping ${JSON.stringify(entry)}`)
      continue
    }
    const { name, host, port, os } = entry
    if (port === undefined && !byHost.has(host)) byHost.set(host, os)
    if (!byName.has(name)) byName.set(name, os)
  }
  return new Map([...byName, ...byHost])
}

const isMissingFile = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT'

/** Read when a connection starts, so a machine the app checks later needs no bridge restart. */
const appSystemsAt = (file: string): Map<string, MachineOs> => {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (!isMissingFile(error)) console.warn(`bull-bridge: cannot read ${file}:`, error)
    return new Map()
  }
  return appSystemsOf(text, file)
}

/**
 * `alias` or `alias:os` per machine; `null` leaves the system to the desktop app's list, and to
 * Windows when the app does not know the machine either.
 */
export const machinesOf = (value: string | undefined): Map<string, MachineOs | null> => {
  const machines = new Map<string, MachineOs | null>()
  for (const item of listOf(value)) {
    const [machine, os, ...rest] = item.split(':')
    if (!MACHINE_NAME.test(machine) || rest.length)
      throw new Error(`BULL_BRIDGE_MACHINES: "${item}" is not an ssh alias`)
    if (os !== undefined && !isMachineOs(os))
      throw new Error(`BULL_BRIDGE_MACHINES: "${os}" is not one of ${machineOsList.join(', ')}`)
    if (machines.has(machine)) throw new Error(`BULL_BRIDGE_MACHINES: "${machine}" is listed twice`)
    machines.set(machine, os ?? null)
  }
  return machines
}

export const tokenFileOf = (env: NodeJS.ProcessEnv): string =>
  env.BULL_BRIDGE_TOKENS ?? join(homedir(), APP_FOLDER, 'bridge-tokens')

/** VAPID wants a way to reach whoever sends: a `mailto:` or `https:` address. */
const pushSubjectOf = (value: string | undefined): string => {
  if (value === undefined) return DEFAULT_PUSH_SUBJECT
  const protocol = URL.parse(value)?.protocol
  if (protocol !== 'mailto:' && protocol !== 'https:')
    throw new Error(`BULL_BRIDGE_PUSH_SUBJECT "${value}" is no mailto: or https: address`)
  return value
}

export const configOf = (env: NodeJS.ProcessEnv): BridgeConfig => ({
  port: portOf(env.BULL_BRIDGE_PORT),
  origins: originsOf(env.BULL_BRIDGE_ORIGINS),
  machines: machinesOf(env.BULL_BRIDGE_MACHINES),
  appMachinesFile: join(homedir(), APP_FOLDER, APP_MACHINES_FILE),
  tokenFile: tokenFileOf(env),
  vapidFile: env.BULL_BRIDGE_VAPID ?? join(homedir(), APP_FOLDER, VAPID_FILE),
  pushFile: env.BULL_BRIDGE_PUSH ?? join(homedir(), APP_FOLDER, PUSH_FILE),
  pushSubject: pushSubjectOf(env.BULL_BRIDGE_PUSH_SUBJECT),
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
  machines: ReadonlyMap<string, MachineOs | null>,
  machine: Machine,
  readAppSystems: () => ReadonlyMap<string, MachineOs>
): [string, string[]] => {
  if (machine === null) return [agentd, ['connect']]
  const listed = machines.get(machine)
  if (listed === undefined) throw new Error(`unknown machine ${machine}`)
  const os = listed ?? readAppSystems().get(machine) ?? DEFAULT_OS
  return [sshProgram(), [...SSH_OPTIONS, machine, CONNECT_COMMAND[os]]]
}

/**
 * `agentd connect` for a machine, here or over `ssh -T`. It starts `agentd serve` when none runs
 * and ends once its stdin closes, so a crashed bridge leaves no relay behind. `isQuiet` drops its
 * stderr: the push watch retries an unreachable machine for hours, ssh would say so every time.
 */
export const agentdSpawner =
  (
    agentd: string,
    machines: ReadonlyMap<string, MachineOs | null>,
    appMachinesFile: string,
    isQuiet = false
  ) =>
  (machine: Machine): AgentdProcess => {
    const [program, args] = agentdCommandOf(agentd, machines, machine, () =>
      appSystemsAt(appMachinesFile)
    )
    const stderr = isQuiet ? 'ignore' : 'inherit'
    return spawn(program, args, { stdio: ['pipe', 'pipe', stderr], windowsHide: true })
  }
