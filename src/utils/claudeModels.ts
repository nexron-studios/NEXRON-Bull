import type { ClaudeModelProps } from '@/types/agentd.type'
import { modelList } from '@/utils/chatTab'

/** Until a Claude has listed its models (or with an agentd too old to pass them on). */
export const FALLBACK_MODELS: readonly ClaudeModelProps[] = modelList.map((value) => ({
  value,
  resolved_model: value,
  display_name: value[0].toUpperCase() + value.slice(1),
  is_overflow: false
}))

/** `claude-opus-5-5-20261001` and `claude-opus-5-5[1m]` → `claude-opus-5-5`. */
const modelKeyOf = (model: string): string =>
  model.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '')

/**
 * The entry a chat runs with: the one whose value it chose, else the first that stands for the
 * same model (a chat started with `claude-opus-5-5` while `opus` still means 5.5). `null` when
 * nothing matches, e.g. no choice made.
 */
export const pickedModelOf = (
  models: readonly ClaudeModelProps[],
  chosen: string | null
): string | null => {
  if (!chosen) return null
  const exact = models.find((model) => model.value === chosen)
  if (exact) return exact.value
  const key = modelKeyOf(chosen)
  return models.find((model) => model.resolved_model === key)?.value ?? null
}

/** An alias such as `opus` follows new releases; a full name pins a version. */
export const isModelAlias = (model: ClaudeModelProps): boolean => !model.value.startsWith('claude-')
