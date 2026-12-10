import { computed, inject, provide, type ComputedRef, type InjectionKey } from 'vue'

const CHAT_FOLDER: InjectionKey<ComputedRef<string>> = Symbol('chatFolder')

/** The chat pane tells its answers the folder Claude works in: relative links point into it. */
export const provideChatFolder = (folderOf: () => string) =>
  provide(CHAT_FOLDER, computed(folderOf))

/** `null` outside a chat pane. */
export const useChatFolder = () => inject(CHAT_FOLDER, null)
