import { inject, provide, type InjectionKey } from 'vue'
import type { LightboxImage } from '@/utils/attachments'

type OpenImage = (image: LightboxImage) => void

const IMAGE_PREVIEW: InjectionKey<OpenImage> = Symbol('imagePreview')

// The chat pane holds the large preview of a picture in an answer: the block Claude is streaming is
// replaced once it ends, and a preview inside it would close with it, marks included.
export const provideImagePreview = (open: OpenImage) => provide(IMAGE_PREVIEW, open)

/** Opens nothing outside a chat pane. */
export const useImagePreview = () => inject(IMAGE_PREVIEW, () => undefined)
