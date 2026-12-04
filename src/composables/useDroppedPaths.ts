import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'
import { droppedFileService } from '@/api/services/droppedFile.service'
import { useMachineLabel } from '@/composables/useMachineLabel'
import type { ChatTabState } from '@/utils/chatTab'
import { dropTextOf, fileNameOf, imageTypeOfPath, quotedPathOf } from '@/utils/droppedPaths'

interface DropTarget {
  /** Attaches images, as a paste or the paperclip does */
  addFiles: (files: File[]) => Promise<void>
  /** Writes text where the caret is, or at the end */
  insertTexts: (texts: string[]) => void
  /** A shell command takes plain paths; `@path` is only for Claude */
  isShell: () => boolean
}

const fulfilled = <T>(results: PromiseSettledResult<T>[]): T[] =>
  results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))

/** One after the other: a drop of many files would open an ssh login per file at once. */
const settleInTurn = async <T>(
  items: readonly string[],
  work: (item: string) => Promise<T>
): Promise<PromiseSettledResult<T>[]> => {
  const results: PromiseSettledResult<T>[] = []
  for (const item of items) results.push(...(await Promise.allSettled([work(item)])))
  return results
}

/**
 * Files dropped on the app window, by path: images become attachments, every other file its path
 * in the prompt. A chat on another machine gets a copy there, since this computer's path means
 * nothing to it (Jonas, 05.12.2026).
 */
export const useDroppedPaths = (tab: () => ChatTabState, target: DropTarget) => {
  const { t } = useI18n()
  const { labelOf } = useMachineLabel()

  const imageOf = async (path: string): Promise<File> => {
    const bytes = await droppedFileService.read(path)
    return new File([bytes], fileNameOf(path), { type: imageTypeOfPath(path) ?? '' })
  }

  const textOf = async (path: string): Promise<string> => {
    const { machine, cwd } = tab()
    if (machine !== null) return quotedPathOf(await droppedFileService.copyToMachine(machine, path))
    return target.isShell() ? quotedPathOf(path) : dropTextOf(path, cwd)
  }

  /** `copiedTo`: the machine the files went to; without one they were read here. */
  const reportFailed = (
    paths: string[],
    results: PromiseSettledResult<unknown>[],
    copiedTo: string | null
  ) => {
    const failed = paths.filter((_, index) => results[index]?.status === 'rejected')
    if (!failed.length) return
    const reasons = results.flatMap((result) =>
      result.status === 'rejected' ? [String(result.reason)] : []
    )
    console.warn('drop.failed', { count: failed.length, reasons })
    const names = failed.map(fileNameOf).join(', ')
    toast.error(
      copiedTo === null
        ? t('chat.drop_read_failed', { names })
        : t('chat.drop_copy_failed', { names, machine: labelOf(copiedTo) ?? copiedTo }),
      { description: reasons.join('\n') }
    )
  }

  const takePaths = async (paths: string[]) => {
    const images = paths.filter((path) => imageTypeOfPath(path) !== null)
    const others = paths.filter((path) => imageTypeOfPath(path) === null)
    const [read, written] = await Promise.all([
      Promise.allSettled(images.map(imageOf)),
      settleInTurn(others, textOf)
    ])
    const texts = fulfilled(written)
    const files = fulfilled(read)
    if (texts.length) target.insertTexts(texts)
    if (files.length) await target.addFiles(files)
    reportFailed(images, read, null)
    reportFailed(others, written, tab().machine)
  }

  return { takePaths }
}
