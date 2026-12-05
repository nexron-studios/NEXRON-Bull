import { invoke } from '@tauri-apps/api/core'

export const localPathService = {
  /** Opens a folder in the file manager, or its folder with the file selected; never runs a file. */
  show: (path: string): Promise<void> => invoke('show_local_path', { path })
}
