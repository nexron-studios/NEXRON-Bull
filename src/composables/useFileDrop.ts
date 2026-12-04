import { computed, onMounted, onUnmounted, ref, type Ref } from 'vue'
import { useDropZone } from '@vueuse/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import type { UnlistenFn } from '@tauri-apps/api/event'
import { isDesktopApp } from '@/lib/platform'

interface FileDropHandlers {
  /** The app window: dropped files as paths on this computer */
  onPaths: (paths: string[]) => void
  /** A browser: dropped files as their contents, no path to them */
  onFiles: (files: File[]) => void
}

interface Point {
  x: number
  y: number
}

const isInside = (element: HTMLElement | null, { x, y }: Point) => {
  if (!element) return false
  const box = element.getBoundingClientRect()
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
}

/**
 * Files dragged over `target` and dropped there. The app window lets the system handle drops, so
 * a dropped file comes with its path (Tauri's drag-drop event); a browser only hands over its
 * contents. Drags of anything but files (text, a tab being sorted) never show the drop area.
 */
export const useFileDrop = (target: Ref<HTMLElement | null>, handlers: FileDropHandlers) => {
  const isDesktop = isDesktopApp()
  const isOverWindowDrop = ref(false)

  const browser = useDropZone(() => (isDesktop ? null : target.value), {
    checkValidity: (items) => [...items].some((item) => item.kind === 'file'),
    onDrop: (files) => {
      if (files?.length) handlers.onFiles(files)
    }
  })

  // Tauri gives physical pixels from the webview's corner; the page measures in CSS pixels.
  const pointOf = ({ x, y }: Point): Point => ({
    x: x / window.devicePixelRatio,
    y: y / window.devicePixelRatio
  })

  let unlisten: UnlistenFn | null = null
  let isUnmounted = false
  onMounted(async () => {
    if (!isDesktop) return
    const stop = await getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (payload.type === 'leave') {
        isOverWindowDrop.value = false
        return
      }
      const isOver = isInside(target.value, pointOf(payload.position))
      isOverWindowDrop.value = payload.type !== 'drop' && isOver
      if (payload.type === 'drop' && isOver && payload.paths.length) handlers.onPaths(payload.paths)
    })
    // The pane may have gone while the listener was being registered.
    if (isUnmounted) stop()
    else unlisten = stop
  })
  onUnmounted(() => {
    isUnmounted = true
    unlisten?.()
  })

  const isDragging = computed(() => browser.isOverDropZone.value || isOverWindowDrop.value)

  return { isDragging }
}
