import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChatNewDialog from '../ChatNewDialog.vue'
import { AgentdTimeoutError } from '@/api/agentdErrors'
import { useSidebarMachine } from '@/composables/useSidebarMachine'
import i18n from '@/i18n'

const { ask, listMachines } = vi.hoisted(() => ({ ask: vi.fn(), listMachines: vi.fn() }))

vi.mock('@/api/services/agentd.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/services/agentd.service')>()),
  agentdService: {
    ask,
    send: vi.fn(),
    waitFor: vi.fn(),
    onEvent: () => () => {},
    onReady: () => () => {}
  }
}))
vi.mock('@/api/services/machine.service', () => ({ machineService: { list: listMachines } }))

enableAutoUnmount(afterEach)

const answerRecent = (recent: () => Promise<unknown>) =>
  ask.mockImplementation((request: { op: string }) =>
    request.op === 'recent' ? recent() : Promise.resolve({ profiles: [], accounts: [] })
  )

const accountOf = (label: string, usedPercent: number) => ({
  profile: `C:\\Users\\me\\.claude-${label}`,
  label,
  email: `${label}@example.com`,
  plan: 'max',
  windows: [
    { key: 'five_hour', used_percent: usedPercent, resets_at: null },
    { key: 'seven_day', used_percent: 10, resets_at: null }
  ],
  fetched_ms: 1,
  problem: null
})

const mountDialog = () => {
  // The sidebar's query for this computer retries once, whatever the default says.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } }
  })
  return mount(ChatNewDialog, {
    props: { open: true },
    global: {
      plugins: [i18n, createPinia(), [VueQueryPlugin, { queryClient }]],
      stubs: { NchResponsiveDialog: { template: '<div><slot /></div>' } }
    }
  })
}

const mountResumeTab = async () => {
  const wrapper = mountDialog()
  await wrapper.findAll('[role="tab"]')[1]?.trigger('mousedown', { button: 0 })
  await flushPromises()
  return wrapper
}

describe('ChatNewDialog', () => {
  beforeEach(() => {
    localStorage.clear()
    ask.mockReset()
    listMachines.mockResolvedValue([])
  })

  it('should say that a sleeping machine is out of reach and ask it again', async () => {
    answerRecent(() => Promise.reject(new AgentdTimeoutError(null)))
    const wrapper = await mountResumeTab()
    await vi.waitFor(() => expect(wrapper.text()).toContain('unreachable'))
    expect(wrapper.text()).not.toContain('No earlier sessions found.')

    answerRecent(() => Promise.resolve({ sessions: [] }))
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Reconnect')
      ?.trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('No earlier sessions found.')
  })

  it('should start on the machine shown in the sidebar each time it opens', async () => {
    listMachines.mockResolvedValue([{ name: 'pc', host: 'pc' }])
    ask.mockImplementation((request: { op: string }, machine: string | null) => {
      if (request.op === 'recent')
        return Promise.resolve({
          sessions: [{ session_id: 's1', cwd: machine === 'pc' ? 'C:\\dev' : '/Users/me/dev' }]
        })
      return Promise.resolve({ profiles: [], accounts: [], branch: null })
    })
    const wrapper = mountDialog()
    await flushPromises()
    const { machineKey } = wrapper.vm.$.appContext.app.runWithContext(useSidebarMachine)
    const reopenOn = async (key: string) => {
      await wrapper.setProps({ open: false })
      machineKey.value = key
      await wrapper.setProps({ open: true })
      await flushPromises()
    }
    const folder = () => wrapper.get<HTMLInputElement>('#folder').element.value

    await reopenOn('pc')
    expect(wrapper.get('#machine').text()).toBe('pc')
    expect(folder()).toBe('C:\\dev')

    await reopenOn('this')
    expect(wrapper.get('#machine').text()).not.toBe('pc')
    expect(folder()).toBe('/Users/me/dev')

    // Both lists are cached by now: the folder still has to follow.
    await reopenOn('pc')
    expect(folder()).toBe('C:\\dev')
  })

  it('should switch to the account with quota once the default turns out to be empty', async () => {
    const accounts = [accountOf('gmail', 100), accountOf('office', 30)]
    let answerQuota = (_answer: unknown) => {}
    ask.mockImplementation((request: { op: string }) => {
      if (request.op === 'quota') return new Promise((resolve) => (answerQuota = resolve))
      if (request.op === 'recent') return Promise.resolve({ sessions: [] })
      return Promise.resolve({
        profiles: accounts.map(({ profile, label, email }) => ({ dir: profile, label, email }))
      })
    })
    const wrapper = mountDialog()
    await flushPromises()
    expect(wrapper.get('#account').text()).toContain('gmail@example.com')

    answerQuota({ accounts })
    await flushPromises()

    expect(wrapper.get('#account').text()).toContain('office@example.com')
    expect(wrapper.text()).toContain('Your default account gmail is empty right now.')

    wrapper
      .findAllComponents({ name: 'Select' })[0]
      ?.vm.$emit('update:modelValue', accounts[0]?.profile)
    await flushPromises()

    expect(wrapper.get('#account').text()).toContain('gmail@example.com')
    expect(wrapper.text()).not.toContain('is empty right now')
  })

  it('should hold a quick start until the quota answered, but not for long', async () => {
    vi.useFakeTimers()
    ask.mockImplementation((request: { op: string }) => {
      if (request.op === 'quota') return new Promise(() => {})
      if (request.op === 'branch') return Promise.resolve({ branch: null })
      if (request.op === 'recent')
        return Promise.resolve({ sessions: [{ session_id: 's1', cwd: '/dev/app' }] })
      return Promise.resolve({
        profiles: ['gmail', 'office'].map((label) => ({ dir: label, label, email: label }))
      })
    })
    const wrapper = mountDialog()
    await wrapper.setProps({ open: false })
    await wrapper.setProps({ open: true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(wrapper.get('[type="submit"]').attributes('disabled')).toBeDefined()

    await vi.advanceTimersByTimeAsync(2500)
    expect(wrapper.get('[type="submit"]').attributes('disabled')).toBeUndefined()
    vi.useRealTimers()
  })
})
