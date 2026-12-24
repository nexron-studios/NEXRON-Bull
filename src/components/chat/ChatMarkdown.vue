<script setup lang="ts">
import { computed, onMounted, shallowRef, useTemplateRef, watch } from 'vue'
import { localPathService } from '@/api/services/localPath.service'
import { useChatFolder } from '@/composables/useChatFolder'
import { useImageNameScope } from '@/composables/useImageNameScope'
import { openLink } from '@/lib/links'
import { isDesktopApp } from '@/lib/platform'
import ChatCallout from '@/components/chat/ChatCallout.vue'
import ChatEmbeddedImage from '@/components/chat/ChatEmbeddedImage.vue'
import { copyText } from '@/lib/clipboard'
import { handleError } from '@/lib/error'
import { renderSegments } from '@/lib/markdown'
import { linkTargetOf } from '@/utils/linkTarget'
import { settledLengthOf } from '@/utils/markdownStream'
import { systemNameOf } from '@/utils/platform'

// `small`: inside a compact card (the plan), where headings stay at body size.
// `hasCalloutActions`: the last answer of a finished turn, whose callouts get their buttons.
// `isStreaming`: the reply Claude is still writing.
// `messageId`: the message this text stands in; its pictures are the ones from back then.
const {
  text,
  size = 'body',
  hasCalloutActions = false,
  isStreaming = false,
  messageId = null
} = defineProps<{
  text: string
  size?: 'body' | 'small'
  hasCalloutActions?: boolean
  isStreaming?: boolean
  messageId?: string | null
}>()

const SIZE_CLASSES = {
  body: 'gap-3 text-body [&_h1]:text-title [&_h2]:text-title',
  small: 'gap-2 text-small [&_h1]:text-body [&_h2]:text-body'
} as const
const SPACING = { body: 'space-y-3', small: 'space-y-2' } as const

const chatScope = useImageNameScope()
const chatFolder = useChatFolder()

// Paths open in the file manager only in the app, and only for a chat on this computer.
const pathSystem = computed(() =>
  isDesktopApp() && chatScope?.value.machine === null ? systemNameOf(navigator.userAgent) : null
)
// Callouts (`> [!question] …`) become components with buttons; the rest stays markdown.
// While Claude writes, the finished paragraphs keep their segments (and their DOM): only the
// paragraph in progress is parsed and replaced with each token.
const settledLength = computed(() => (isStreaming ? settledLengthOf(text) : text.length))
const settledText = computed(() => text.slice(0, settledLength.value))
const settledSegments = computed(() => renderSegments(settledText.value, pathSystem.value))
const segments = computed(() =>
  settledLength.value === text.length
    ? settledSegments.value
    : [
        ...settledSegments.value,
        ...renderSegments(text.slice(settledLength.value), pathSystem.value)
      ]
)

// The places markdown left for embedded images. A component cannot render inside v-html, so each
// image is teleported into its place; new HTML brings new places, and the images move along.
const root = useTemplateRef<HTMLElement>('root')
const imagePlaces = shallowRef<HTMLElement[]>([])
const findImagePlaces = () => {
  const places = [...(root.value?.querySelectorAll<HTMLElement>('[data-image]') ?? [])]
  if (places.length || imagePlaces.value.length) imagePlaces.value = places
}
onMounted(findImagePlaces)
watch(segments, findImagePlaces, { flush: 'post' })

const copyCode = (button: HTMLElement) => {
  void copyText(button.closest('pre')?.querySelector('code')?.textContent ?? '')
}

const showPath = (path: string) => void localPathService.show(path).catch(handleError)

// The href as Claude wrote it: `link.href` would resolve `src/a.ts` or `#x` against Bull's own
// address, which the system browser cannot open and the phone would open as Bull itself.
const followLink = (href: string) => {
  const linkTarget = linkTargetOf(href, pathSystem.value, chatFolder?.value ?? null)
  switch (linkTarget.kind) {
    case 'web':
      return void openLink(linkTarget.url).catch(handleError)
    case 'path':
      return showPath(linkTarget.path)
    case 'none':
      return
    default: {
      const unhandled: never = linkTarget
      throw new Error(`Unhandled link target: ${JSON.stringify(unhandled)}`)
    }
  }
}

// Links would navigate the app window away; they open in the system browser instead.
const handleClick = (event: MouseEvent) => {
  const target = event.target as HTMLElement
  const copyButton = target.closest<HTMLElement>('[data-copy]')
  if (copyButton) return copyCode(copyButton)
  const path = target.closest<HTMLElement>('[data-path]')?.dataset.path
  if (path) return showPath(path)
  const link = target.closest('a')
  if (!link) return
  event.preventDefault()
  followLink(link.getAttribute('href') ?? '')
}
</script>

<template>
  <div
    ref="root"
    :class="SIZE_CLASSES[size]"
    class="flex max-w-[72ch] flex-col break-words [&_.path-link]:cursor-pointer [&_.path-link]:rounded [&_.path-link]:text-link [&_.path-link]:underline [&_.path-link]:decoration-link/40 [&_.path-link]:decoration-dotted [&_.path-link]:underline-offset-3 [&_.path-link:focus-visible]:ring-2 [&_.path-link:focus-visible]:ring-ring [&_.path-link:focus-visible]:outline-none [&_.path-link:hover]:text-link-hover [&_.path-link:hover]:decoration-link-hover [&_.preview-link]:ml-1 [&_.preview-link]:inline-flex [&_.preview-link]:items-center [&_.preview-link]:gap-1 [&_.preview-link]:rounded-md [&_.preview-link]:border [&_.preview-link]:border-border [&_.preview-link]:px-1.5 [&_.preview-link]:align-middle [&_.preview-link]:text-meta [&_.preview-link]:text-muted-foreground [&_.preview-link]:transition-colors [&_.preview-link_svg]:size-3.5 [&_.preview-link:focus-visible]:ring-2 [&_.preview-link:focus-visible]:ring-ring [&_.preview-link:focus-visible]:outline-none [&_.preview-link:hover]:bg-accent [&_.preview-link:hover]:text-foreground [&_.task-check]:mr-1 [&_.task-check]:align-middle [&_.task-check]:accent-good [&_.task-item]:-ml-5 [&_.task-item]:list-none [&_a]:rounded-sm [&_a]:text-link [&_a]:underline [&_a]:decoration-link/40 [&_a]:underline-offset-3 [&_a:hover]:bg-link/12 [&_a:hover]:text-link-hover [&_a:hover]:decoration-link-hover [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-subtle [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-small [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_hr]:border-border [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5"
    @click="handleClick"
  >
    <template v-for="(segment, index) in segments" :key="index">
      <!-- eslint-disable-next-line vue/no-v-html -- markdown-it runs with html: false -->
      <div v-if="segment.kind === 'markdown'" :class="SPACING[size]" v-html="segment.html" />
      <ChatCallout
        v-else
        :callout="segment.callout"
        :html="segment.html"
        :has-actions="hasCalloutActions"
      />
    </template>
    <Teleport v-for="(place, index) in imagePlaces" :key="index" :to="place">
      <ChatEmbeddedImage
        :path="place.dataset.image ?? ''"
        :label="place.dataset.label ?? ''"
        :message-id
      />
    </Teleport>
  </div>
</template>
