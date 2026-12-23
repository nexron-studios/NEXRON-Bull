import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { describe, expect, it } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'
import OverviewDoneSection from '../OverviewDoneSection.vue'
import i18n from '@/i18n'

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: '/', component: { template: '<div />' } }]
})

const retryButtonsOf = (isFetching: boolean) =>
  mount(OverviewDoneSection, {
    props: {
      range: 'all',
      done: [],
      now: 0,
      isPending: false,
      isError: true,
      isFetching,
      failedMachines: ['laptop'],
      hasLoadingMachines: false,
      scroller: null
    },
    global: {
      plugins: [i18n, createPinia(), router],
      stubs: { OverviewDoneControls: true, OverviewDoneList: true, NchIconButton: true }
    }
  })
    .findAll('button')
    .filter((button) => ['Reconnect', 'Try again'].includes(button.text()))
    .map((button) => button.attributes('disabled'))

describe('OverviewDoneSection', () => {
  it('should show on both retry buttons that a retry runs', () => {
    expect(retryButtonsOf(false)).toEqual([undefined, undefined])
    expect(retryButtonsOf(true)).toEqual(['', ''])
  })
})
