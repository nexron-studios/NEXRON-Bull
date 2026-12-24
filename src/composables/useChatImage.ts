import { computed, toValue, type MaybeRefOrGetter } from 'vue'
import { useQuery, useQueryClient } from '@tanstack/vue-query'
import { agentdService } from '@/api/services/agentd.service'
import { useImageNameScope } from '@/composables/useImageNameScope'
import { useChatStore } from '@/stores/chat'
import { base64Bytes, toDataUrl, type LightboxImage } from '@/utils/attachments'
import { fileNameOfPath } from '@/utils/localImage'

/** Some megabytes over SSH take a while; an offline machine never answers. */
const CHAT_IMAGE_TIMEOUT_MS = 60 * 1000

/**
 * A picture file Claude embeds in its answer, read by agentd on the machine the chat runs on. An
 * agentd from before the op answers with an error, like for a file that is gone. `messageId` is
 * `null` while Claude still writes the message.
 */
export const useChatImage = (
  path: MaybeRefOrGetter<string>,
  messageId: MaybeRefOrGetter<string | null>,
  isWanted: MaybeRefOrGetter<boolean>
) => {
  const chat = useChatStore()
  const queryClient = useQueryClient()
  const scope = useImageNameScope()
  const tab = computed(() => chat.tabs.find((t) => t.id === scope?.value.tabId) ?? null)
  const keyOf = (message: string | null) => [
    'agentd',
    'chat_image',
    tab.value?.machine,
    tab.value?.profile,
    tab.value?.sessionId,
    tab.value?.cwd,
    toValue(path),
    message
  ]

  const query = useQuery({
    queryKey: computed(() => keyOf(toValue(messageId))),
    queryFn: async (): Promise<LightboxImage> => {
      if (!tab.value) throw new Error('No chat to look the image up in')
      const { machine, profile, sessionId, cwd } = tab.value
      const { media_type, data } = await agentdService.ask<'chat_image'>(
        {
          op: 'chat_image',
          profile,
          session_id: sessionId,
          message_id: toValue(messageId),
          cwd,
          path: toValue(path)
        },
        machine,
        CHAT_IMAGE_TIMEOUT_MS
      )
      return {
        src: toDataUrl(media_type, data),
        name: fileNameOfPath(toValue(path)),
        bytes: base64Bytes(data)
      }
    },
    // The finished message replaces the one that streamed: its picture stays until the new read.
    // Only there: an older message can mean another file of the same name.
    placeholderData: () =>
      tab.value?.messages.at(-1)?.uuid === toValue(messageId)
        ? queryClient.getQueryData<LightboxImage>(keyOf(null))
        : undefined,
    enabled: () => toValue(isWanted) && !!tab.value,
    // Claude renders the same file again under the same name, so each new answer reads it anew.
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false
  })

  return { image: query.data, isError: query.isError, reload: () => void query.refetch() }
}
