import { describe, expect, it } from 'vitest'
import { isOlderAgentd } from '../agentdBuild'

const BUNDLED = '1795900000.0123456789abcdef'

describe('isOlderAgentd', () => {
  it('should call a server from before builds were reported older', () => {
    expect(isOlderAgentd(null, BUNDLED)).toBe(true)
  })

  it('should call a server built from earlier, other sources older', () => {
    expect(isOlderAgentd('1795800000.fedcba9876543210', BUNDLED)).toBe(true)
  })

  it('should leave a server built from newer sources alone', () => {
    expect(isOlderAgentd('1796000000.fedcba9876543210', BUNDLED)).toBe(false)
  })

  it('should leave a server with the same sources alone, whatever its checkout time', () => {
    expect(isOlderAgentd('1795800000.0123456789abcdef', BUNDLED)).toBe(false)
  })

  it('should call a server older whose build it cannot read', () => {
    expect(isOlderAgentd('0123456789abcdef', BUNDLED)).toBe(true)
  })

  it('should claim nothing when the bundled build is unreadable', () => {
    expect(isOlderAgentd(null, 'dev')).toBe(false)
  })
})
