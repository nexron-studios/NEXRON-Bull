/** A build as `agentd/build_id.rs` names it: when its sources last changed, and their hash. */
interface AgentdBuild {
  changedAt: number
  hash: string
}

const BUILD_PATTERN = /^(?<changedAt>\d+)\.(?<hash>[0-9a-f]+)$/

const parseBuild = (build: string): AgentdBuild | null => {
  const groups = BUILD_PATTERN.exec(build)?.groups
  return groups ? { changedAt: Number(groups.changedAt), hash: groups.hash ?? '' } : null
}

/**
 * Whether the running server is older than the agentd the app ships. `null` is a server from
 * before builds were reported, which is older by definition. Equal sources are equal however
 * their checkouts' times differ; a newer server (a dev build beside the installed app) is fine.
 */
export const isOlderAgentd = (running: string | null, bundled: string): boolean => {
  const ours = parseBuild(bundled)
  if (!ours) return false
  const theirs = running === null ? null : parseBuild(running)
  if (!theirs) return true
  return theirs.hash !== ours.hash && theirs.changedAt < ours.changedAt
}
