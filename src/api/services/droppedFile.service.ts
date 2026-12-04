import { invoke } from '@tauri-apps/api/core'

/** Files dropped on the app window arrive as paths; these reach their contents. Desktop only. */
export const droppedFileService = {
  /** The bytes of a dropped image, to attach it. */
  read: async (path: string): Promise<ArrayBuffer> =>
    invoke<ArrayBuffer>('read_dropped_file', { path }),

  /** Copies a dropped file to an SSH machine and gives back its path there. */
  copyToMachine: async (machine: string, path: string): Promise<string> =>
    invoke<string>('copy_to_machine', { machine, path })
}
