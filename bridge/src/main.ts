import { watchFile } from 'node:fs'
import { hostname } from 'node:os'
import {
  configOf,
  sshMachineReader,
  tokenFileOf,
  type BridgeConfig,
  type SshMachines
} from './config.ts'
import { agentdSpawner, watchKeeper } from './machines.ts'
import { loadVapidKeys, openPushStore, webPushSender, type PushStore } from './push.ts'
import { payloadOf } from './pushText.ts'
import { createBridge, type Machine, type PushDesk } from './relay.ts'
import { createToken, isKnownToken, loadTokenHashes, tokenHashOf } from './tokens.ts'
import { watchMachine, type TabNotice } from './watch.ts'

/** Caddy sits in front; the bridge itself is never reachable from outside this machine. */
const HOST = '127.0.0.1'
const DEFAULT_DEVICE = 'phone'
/** How often the app's machine list is looked at; a stat, so it also sees a replaced file. */
const MACHINES_POLL_MS = 5_000

const commandList = ['serve', 'token'] as const
type Command = (typeof commandList)[number]

const commandOf = (value: string | undefined): Command => {
  const command = commandList.find((known) => known === (value ?? 'serve'))
  if (!command) throw new Error(`unknown command "${value}"; use ${commandList.join(' or ')}`)
  return command
}

const printToken = async (device: string) => {
  const file = tokenFileOf(process.env)
  const token = await createToken(file, device)
  console.log(`Token for ${device} (shown once, enter it in Bull on that device):\n\n${token}\n`)
  console.log(`Its hash is in ${file}; delete that line to lock the device out again.`)
}

/** Read for every push, so a deleted token line also ends that device's pushes. */
const knownHashesOf = async (tokenFile: string): Promise<Set<string>> =>
  new Set((await loadTokenHashes(tokenFile)).map((hash) => hash.toString('hex')))

const pushNotice = async (store: PushStore, tokenFile: string, notice: TabNotice) =>
  store.send(
    notice.reason,
    (language) => payloadOf(notice, language),
    await knownHashesOf(tokenFile)
  )

interface PushService {
  desk: PushDesk
  /** The machine list changed: watch the new machines, let go of the others. */
  followMachines: () => void
}

/** Keys and subscriptions, and a watch on every machine that tells what to push. */
const startPush = async (
  config: BridgeConfig,
  readMachines: () => SshMachines
): Promise<PushService> => {
  const keys = await loadVapidKeys(config.vapidFile)
  const store = await openPushStore(config.pushFile, webPushSender(keys, config.pushSubject))
  const { spawnAgentd, endOutdated } = agentdSpawner(config.agentd, readMachines, true)
  const watch = (machine: Machine) =>
    watchMachine({
      machine,
      spawnAgentd,
      onNotice: (notice) =>
        void pushNotice(store, config.tokenFile, notice).catch((error: unknown) =>
          console.error('bull-bridge: push failed:', error)
        )
    })
  watch(null)
  const keepWatches = watchKeeper(watch)
  keepWatches(readMachines())
  return {
    desk: {
      publicKey: keys.publicKey,
      subscribe: (token, subscription, language, reasons) =>
        store.subscribe(tokenHashOf(token), subscription, language, reasons),
      unsubscribe: (token, endpoint) => store.unsubscribe(tokenHashOf(token), endpoint)
    },
    followMachines: () => {
      keepWatches(readMachines())
      endOutdated()
    }
  }
}

const serve = async () => {
  const config = configOf(process.env)
  // Fails here, not at the first phone, when no token was made yet or the file is broken.
  await loadTokenHashes(config.tokenFile).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    throw new Error(`no device token yet (${config.tokenFile}): run "npm run token -- <device>"`)
  })
  const readMachines = sshMachineReader(config)
  const devices = agentdSpawner(config.agentd, readMachines)
  const push = await startPush(config, readMachines)
  const server = createBridge({
    origins: config.origins,
    // Read again for every device, so a removed line locks it out without a restart.
    isAuthorized: async (token) => isKnownToken(await loadTokenHashes(config.tokenFile), token),
    // The short name, as the user calls the machine: no domain behind it.
    host: hostname().split('.')[0],
    machines: () => [...readMachines().keys()],
    spawnAgentd: devices.spawnAgentd,
    push: push.desk
  })
  watchFile(config.appMachinesFile, { interval: MACHINES_POLL_MS }, () => {
    push.followMachines()
    devices.endOutdated()
  })
  server.listen(config.port, HOST, () =>
    console.log(
      `bull-bridge on ws://${HOST}:${config.port}/ws for ${[...config.origins].join(', ')}`
    )
  )
}

const [commandArg, deviceArg] = process.argv.slice(2)
const command = commandOf(commandArg)
switch (command) {
  case 'serve':
    await serve()
    break
  case 'token':
    await printToken(deviceArg ?? DEFAULT_DEVICE)
    break
  default: {
    const unhandled: never = command
    throw new Error(`Unhandled command: ${unhandled}`)
  }
}
