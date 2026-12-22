import { describe, expect, it } from 'vitest'
import type { ClaudeModelProps } from '@/types/agentd.type'
import { isModelAlias, pickedModelOf } from '../claudeModels'

const model = (value: string, resolved: string, isOverflow = false): ClaudeModelProps => ({
  value,
  resolved_model: resolved,
  display_name: value,
  is_overflow: isOverflow
})

const MODELS = [
  model('opus', 'claude-opus-5-6'),
  model('claude-opus-5-5', 'claude-opus-5-5'),
  model('claude-opus-4-8', 'claude-opus-4-8', true)
]

describe('pickedModelOf', () => {
  it('should pick the entry whose value the chat chose', () => {
    expect(pickedModelOf(MODELS, 'opus')).toBe('opus')
    expect(pickedModelOf(MODELS, 'claude-opus-4-8')).toBe('claude-opus-4-8')
  })

  it('should match a full name with a date or window suffix by the model it stands for', () => {
    expect(pickedModelOf(MODELS, 'claude-opus-5-5-20261001')).toBe('claude-opus-5-5')
    expect(pickedModelOf([model('opus', 'claude-opus-5-5')], 'claude-opus-5-5[1m]')).toBe('opus')
  })

  it('should prefer the pinned entry over an alias that stands for the same version', () => {
    const models = [model('opus', 'claude-opus-5-5'), model('claude-opus-5-5', 'claude-opus-5-5')]
    expect(pickedModelOf(models, 'claude-opus-5-5[1m]')).toBe('claude-opus-5-5')
  })

  it('should pick nothing without a choice or a match', () => {
    expect(pickedModelOf(MODELS, null)).toBeNull()
    expect(pickedModelOf(MODELS, 'claude-sonnet-5-5')).toBeNull()
  })
})

describe('isModelAlias', () => {
  it('should tell an alias from a pinned version', () => {
    expect(isModelAlias(MODELS[0])).toBe(true)
    expect(isModelAlias(MODELS[1])).toBe(false)
  })
})
