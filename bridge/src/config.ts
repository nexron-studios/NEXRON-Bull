import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Machine } from './relay.ts'

/** Bull's data folder, the same one agentd and the desktop app use. */
const APP_FOLDER = '.nexron-chat'
const DEFAULT_PORT = 3060
const MAX_PORT = 65_535
/** An ssh alias from the bridge user's ~/.ssh/config; never something ssh reads as an option. */
const MACHINE_NAME = /^[A-Za-z0-9][\w.-]{0,62}$/

/** The desktop app's own list of machines, with the system its last check found on each. */
const APP_MACHINES_FILE = 'machines.json'
/** In BULL_BRIDGE_MACHINES: also every machine of the desktop app's list, as it is right now */
const ALL_APP_MACHINES = '*'
/** `check_host` and `validated` in src-tauri/src/machines.rs: never something ssh reads as an option */
const APP_HOST = /^(?!-)[\p{L}\p{N}.\-_:[\]%]+$/u
const APP_USER = /^(?!-)[\p{L}\p{N}._\-\\]+$/u
const SSH_PORT = 22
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
  /**
   * Whether the phone also reaches the machines of the desktop app's list. Off unless asked for:
   * that list starts as the hosts of `~/.ssh/config`, which nobody picked for the phone.
   */
  hasAppMachines: boolean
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

const isPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_PORT

/** An entry of the desktop app's machines.json (`MachineEntry`); `os` once the app found it. */
export interface AppMachine {
  name: string
  host: string
  user?: string
  port?: number
  os?: MachineOs
}

const isAppMachine = (value: unknown): value is AppMachine =>
  isRecord(value) &&
  typeof value.name === 'string' &&
  value.name !== '' &&
  typeof value.host === 'string' &&
  APP_HOST.test(value.host) &&
  (value.user === undefined || (typeof value.user === 'string' && APP_USER.test(value.user))) &&
  (value.port === undefined || isPort(value.port)) &&
  (value.os === undefined || isMachineOs(value.os))

/**
 * The desktop app's machines.json. Entries this bridge cannot read (a newer app) are left out, so
 * every other machine still works; `null` when the file as a whole is no list.
 */
export const appMachinesOf = (text: string, file: string): AppMachine[] | null => {
  let entries: unknown
  try {
    entries = JSON.parse(text)
  } catch (error) {
    console.warn(`bull-bridge: ${file} is not valid JSON:`, error)
    return null
  }
  if (!Array.isArray(entries)) {
    console.warn(`bull-bridge: ${file} is not a list of machines`)
    return null
  }
  return entries.filter((entry): entry is AppMachine => {
    const isReadable = isAppMachine(entry)
    if (!isReadable) console.warn(`bull-bridge: ${file}: skipping ${JSON.stringify(entry)}`)
    return isReadable
  })
}

/**
 * The systems the app found, by ssh host and then by machine name. A host counts only without a
 * port of its own: `ssh <host>` from the bridge reaches port 22, which may be another system.
 */
const appSystemsOf = (entries: readonly AppMachine[]): Map<string, MachineOs> => {
  const byHost = new Map<string, MachineOs>()
  const byName = new Map<string, MachineOs>()
  for (const { name, host, port, os } of entries) {
    // Never checked by the app: the fallback decides.
    if (os === undefined) continue
    if (port === undefined && !byHost.has(host)) byHost.set(host, os)
    if (!byName.has(name)) byName.set(name, os)
  }
  return new Map([...byName, ...byHost])
}

const isMissingFile = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT'

/** `null` when it cannot be read right now, e.g. while the app writes it. No file: no machines. */
const appMachinesAt = (file: string): AppMachine[] | null => {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (isMissingFile(error)) return []
    console.warn(`bull-bridge: cannot read ${file}:`, error)
    return null
  }
  return appMachinesOf(text, file)
}

/**
 * `alias` or `alias:os` per machine; `null` leaves the system to the desktop app's list, and to
 * Windows when the app does not know the machine either. The `*` names none (`hasAppMachines`).
 */
export const machinesOf = (value: string | undefined): Map<string, MachineOs | null> => {
  const machines = new Map<string, MachineOs | null>()
  for (const item of listOf(value)) {
    if (item === ALL_APP_MACHINES) continue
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
  hasAppMachines: listOf(env.BULL_BRIDGE_MACHINES).includes(ALL_APP_MACHINES),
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

/** What ssh gets for each machine the phone may reach, by the name the app shows. */
export type SshMachines = ReadonlyMap<string, readonly string[]>

type MachineChoice = Pick<BridgeConfig, 'machines' | 'hasAppMachines'>

/**
 * The machines of BULL_BRIDGE_MACHINES, then those of the app's list when `*` asks for them. One
 * the first list already names, by name or by ssh host, stays as it is written there.
 */
export const sshMachinesOf = (
  { machines, hasAppMachines }: MachineChoice,
  appMachines: readonly AppMachine[]
): SshMachines => {
  const systems = appSystemsOf(appMachines)
  // Machine and host names have no case, neither in the app nor in DNS.
  const named = new Set([...machines.keys()].map((alias) => alias.toLowerCase()))
  const isNamed = ({ name, host, user, port = SSH_PORT }: AppMachine) =>
    named.has(name.toLowerCase()) ||
    (user === undefined && port === SSH_PORT && named.has(host.toLowerCase()))
  const reached = new Map<string, readonly string[]>()
  for (const [alias, os] of machines)
    reached.set(alias, [alias, CONNECT_COMMAND[os ?? systems.get(alias) ?? DEFAULT_OS]])
  if (!hasAppMachines) return reached
  for (const appMachine of appMachines) {
    if (isNamed(appMachine)) continue
    const { name, host, user, port, os } = appMachine
    const target = user === undefined ? host : `${user}@${host}`
    const portArgs = port === undefined ? [] : ['-p', String(port)]
    reached.set(name, [...portArgs, target, CONNECT_COMMAND[os ?? DEFAULT_OS]])
  }
  return reached
}

/**
 * Reads the list each time, so a machine added or checked in the app needs no bridge restart. A
 * list that cannot be read right now changes nothing: the last good one stays.
 */
export const sshMachineReader = (config: MachineChoice & { appMachinesFile: string }) => {
  let appMachines: readonly AppMachine[] = []
  return (): SshMachines => {
    appMachines = appMachinesAt(config.appMachinesFile) ?? appMachines
    return sshMachinesOf(config, appMachines)
  }
}

/** Program and arguments of the connection to a machine; `null` is the bridge's own. */
export const agentdCommandOf = (
  agentd: string,
  machines: SshMachines,
  machine: Machine
): [string, string[]] => {
  if (machine === null) return [agentd, ['connect']]
  const target = machines.get(machine)
  if (!target) throw new Error(`unknown machine ${machine}`)
  return [sshProgram(), [...SSH_OPTIONS, ...target]]
}
