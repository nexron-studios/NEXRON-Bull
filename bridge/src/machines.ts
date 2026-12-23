import { spawn } from 'node:child_process'
import { agentdCommandOf, type SshMachines } from './config.ts'
import type { AgentdProcess, Machine } from './relay.ts'

const targetOf = (machines: SshMachines, machine: Machine): string | undefined =>
  machine === null ? undefined : JSON.stringify(machines.get(machine))

export interface AgentdSpawner {
  /** `agentd connect` for the machine; throws for one that is not on the list right now */
  spawnAgentd: (machine: Machine) => AgentdProcess
  /** Ends the connections to machines the list dropped or reaches another way by now. */
  endOutdated: () => void
}

/**
 * `agentd connect` for a machine, here or over `ssh -T`. It starts `agentd serve` when none runs
 * and ends once its stdin closes, so a crashed bridge leaves no relay behind. `isQuiet` drops its
 * stderr: the push watch retries an unreachable machine for hours, ssh would say so every time.
 */
export const agentdSpawner = (
  agentd: string,
  readMachines: () => SshMachines,
  isQuiet = false,
  start: typeof spawn = spawn
): AgentdSpawner => {
  const running = new Map<AgentdProcess, { machine: Machine; target: string | undefined }>()
  return {
    spawnAgentd: (machine) => {
      const machines = readMachines()
      const [program, args] = agentdCommandOf(agentd, machines, machine)
      const stderr = isQuiet ? 'ignore' : 'inherit'
      const child = start(program, args, { stdio: ['pipe', 'pipe', stderr], windowsHide: true })
      running.set(child, { machine, target: targetOf(machines, machine) })
      child.on('close', () => running.delete(child))
      return child
    },
    endOutdated: () => {
      const machines = readMachines()
      for (const [child, { machine, target }] of running)
        if (targetOf(machines, machine) !== target) child.kill()
    }
  }
}

/**
 * Keeps one watch per machine on the list: starts the new ones, stops those that left it, and
 * starts again one that is reached another way, whose watch may be waiting out a long retry pause.
 */
export const watchKeeper = (watch: (machine: string) => () => void) => {
  const watches = new Map<string, { target: string | undefined; stop: () => void }>()
  return (machines: SshMachines) => {
    for (const [machine, { target, stop }] of watches) {
      if (targetOf(machines, machine) === target) continue
      stop()
      watches.delete(machine)
    }
    for (const machine of machines.keys())
      if (!watches.has(machine))
        watches.set(machine, { target: targetOf(machines, machine), stop: watch(machine) })
  }
}
