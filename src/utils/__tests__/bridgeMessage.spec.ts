import { describe, expect, it } from 'vitest'
import { parseBridgeMessage } from '../bridgeMessage'

describe('parseBridgeMessage', () => {
  it('should read the name of the bridge machine from ready', () => {
    const line = JSON.stringify({
      type: 'ready',
      host: 'NEXRON-SERVER',
      machines: ['as-pc'],
      pushKey: 'k'
    })

    expect(parseBridgeMessage(line)).toEqual({
      type: 'ready',
      host: 'NEXRON-SERVER',
      machines: ['as-pc'],
      pushKey: 'k'
    })
  })

  it('should leave the name empty for a bridge that sends none', () => {
    const line = JSON.stringify({ type: 'ready', machines: [] })

    expect(parseBridgeMessage(line)).toEqual({
      type: 'ready',
      host: '',
      machines: [],
      pushKey: null
    })
  })
})
