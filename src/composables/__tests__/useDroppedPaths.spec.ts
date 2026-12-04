import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { ChatTabState } from '@/utils/chatTab'
import { useDroppedPaths } from '../useDroppedPaths'

const { read, copyToMachine, toastError } = vi.hoisted(() => ({
  read: vi.fn(),
  copyToMachine: vi.fn(),
  toastError: vi.fn()
}))
vi.mock('@/api/services/droppedFile.service', () => ({
  droppedFileService: { read, copyToMachine }
}))
vi.mock('vue-sonner', () => ({ toast: { error: toastError } }))
vi.mock('@/composables/useMachineLabel', () => ({
  useMachineLabel: () => ({ labelOf: (machine: string | null) => machine ?? 'Dieser PC' })
}))

const tabOn = (machine: string | null, cwd: string) => ({ machine, cwd }) as ChatTabState

const drop = async (tab: ChatTabState, paths: string[], isShell = false) => {
  const addFiles = vi.fn(() => Promise.resolve())
  const insertTexts = vi.fn()
  let takePaths: (paths: string[]) => Promise<void> = () => Promise.resolve()
  mount(
    defineComponent({
      setup: () => {
        takePaths = useDroppedPaths(() => tab, {
          addFiles,
          insertTexts,
          isShell: () => isShell
        }).takePaths
        return () => h('div')
      }
    }),
    { global: { plugins: [i18n] } }
  )
  await takePaths(paths)
  await flushPromises()
  return { addFiles, insertTexts }
}

describe('useDroppedPaths', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    read.mockReset()
    copyToMachine.mockReset()
    toastError.mockReset()
  })

  it('should write the paths of files on this computer into the prompt', async () => {
    const { insertTexts } = await drop(tabOn(null, 'C:\\me\\app'), [
      'C:\\me\\app\\docs\\plan.md',
      'C:\\Users\\jo\\My Scan.pdf'
    ])

    expect(insertTexts).toHaveBeenCalledWith(['@docs/plan.md', '"C:\\Users\\jo\\My Scan.pdf"'])
  })

  it('should write a plain path into a shell command, where @ means nothing', async () => {
    const { insertTexts } = await drop(
      tabOn(null, '/home/jo/app'),
      ['/home/jo/app/src/main.ts'],
      true
    )

    expect(insertTexts).toHaveBeenCalledWith(['/home/jo/app/src/main.ts'])
  })

  it('should say an image could not be read, also in a chat on another machine', async () => {
    read.mockRejectedValue('denied')

    await drop(tabOn('nexron-server', '/home/jo'), ['/home/jo/shots/a.png'])

    expect(toastError).toHaveBeenCalledWith('Could not read: a.png.', { description: 'denied' })
  })

  it('should attach a dropped image with its name and type instead of writing its path', async () => {
    read.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)

    const { addFiles, insertTexts } = await drop(tabOn(null, 'C:\\me\\app'), ['C:\\shots\\a.PNG'])

    const [[files]] = addFiles.mock.calls as unknown as [[File[]]]
    expect(files.map((file) => [file.name, file.type, file.size])).toEqual([
      ['a.PNG', 'image/png', 3]
    ])
    expect(insertTexts).not.toHaveBeenCalled()
  })

  it('should copy a file for a chat on another machine and write the path there', async () => {
    copyToMachine.mockResolvedValue('/home/jo/.nexron-chat/dropped/1a/plan.md')

    const { insertTexts } = await drop(tabOn('nexron-server', '/home/jo/app'), ['C:\\me\\plan.md'])

    expect(copyToMachine).toHaveBeenCalledWith('nexron-server', 'C:\\me\\plan.md')
    expect(insertTexts).toHaveBeenCalledWith(['/home/jo/.nexron-chat/dropped/1a/plan.md'])
  })

  it('should name the files that could not be copied and keep the ones that were', async () => {
    copyToMachine
      .mockResolvedValueOnce('/home/jo/.nexron-chat/dropped/1a/a.md')
      .mockRejectedValueOnce('copying failed')

    const { insertTexts } = await drop(tabOn('nexron-server', '/home/jo'), ['C:\\a.md', 'C:\\b.md'])

    expect(insertTexts).toHaveBeenCalledWith(['/home/jo/.nexron-chat/dropped/1a/a.md'])
    expect(toastError).toHaveBeenCalledWith('Could not copy b.md to nexron-server.', {
      description: 'copying failed'
    })
  })
})
