import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h, ref } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useFileDrop } from '../useFileDrop'

type DragDrop =
  | { type: 'enter' | 'drop'; paths: string[]; position: { x: number; y: number } }
  | { type: 'over'; position: { x: number; y: number } }
  | { type: 'leave' }

const { webview, unlisten } = vi.hoisted(() => ({
  webview: { handler: null as ((event: { payload: DragDrop }) => void) | null },
  unlisten: vi.fn()
}))
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: (event: { payload: DragDrop }) => void) => {
      webview.handler = handler
      return Promise.resolve(unlisten)
    }
  })
}))
vi.mock('@/lib/platform', () => ({ isDesktopApp: () => true }))

// The pane covers x 100–500 and y 0–400 in CSS pixels; the window draws at 2 physical per CSS px.
const PANE = { left: 100, right: 500, top: 0, bottom: 400 }
const SCALE = 2
const inPane = { x: 300 * SCALE, y: 200 * SCALE }
const inSidebar = { x: 50 * SCALE, y: 200 * SCALE }

const send = (payload: DragDrop) => webview.handler?.({ payload })

const mountPane = () => {
  const onPaths = vi.fn()
  const onFiles = vi.fn()
  const drop: { state: ReturnType<typeof useFileDrop> | null } = { state: null }
  const Pane = defineComponent({
    setup: () => {
      const pane = ref<HTMLElement | null>(null)
      drop.state = useFileDrop(pane, { onPaths, onFiles })
      return () => h('section', { ref: pane })
    }
  })
  const wrapper = mount(Pane)
  vi.spyOn(wrapper.element, 'getBoundingClientRect').mockReturnValue(PANE as DOMRect)
  return { wrapper, onPaths, onFiles, isDragging: () => drop.state?.isDragging.value }
}

describe('useFileDrop in the app window', () => {
  beforeEach(() => {
    webview.handler = null
    unlisten.mockClear()
    vi.stubGlobal('devicePixelRatio', SCALE)
  })

  it('should show the drop area while files are dragged over the pane', async () => {
    const { isDragging } = mountPane()
    await flushPromises()

    send({ type: 'enter', paths: ['C:\\a.pdf'], position: inPane })

    expect(isDragging()).toBe(true)
  })

  it('should hide the drop area once the drag moves off the pane or leaves the window', async () => {
    const { isDragging } = mountPane()
    await flushPromises()
    send({ type: 'enter', paths: ['C:\\a.pdf'], position: inPane })

    send({ type: 'over', position: inSidebar })
    const afterMove = isDragging()
    send({ type: 'over', position: inPane })
    send({ type: 'leave' })

    expect([afterMove, isDragging()]).toEqual([false, false])
  })

  it('should hand over the paths dropped on the pane and hide the drop area', async () => {
    const { onPaths, isDragging } = mountPane()
    await flushPromises()
    send({ type: 'enter', paths: ['C:\\a.pdf'], position: inPane })

    send({ type: 'drop', paths: ['C:\\a.pdf', 'C:\\b.png'], position: inPane })

    expect(onPaths).toHaveBeenCalledWith(['C:\\a.pdf', 'C:\\b.png'])
    expect(isDragging()).toBe(false)
  })

  it('should ignore a drop next to the pane', async () => {
    const { onPaths } = mountPane()
    await flushPromises()

    send({ type: 'drop', paths: ['C:\\a.pdf'], position: inSidebar })

    expect(onPaths).not.toHaveBeenCalled()
  })

  it('should stop listening when the pane goes', async () => {
    const { wrapper } = mountPane()
    await flushPromises()

    wrapper.unmount()

    expect(unlisten).toHaveBeenCalledTimes(1)
  })
})
