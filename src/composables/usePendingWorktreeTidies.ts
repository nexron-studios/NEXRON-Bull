import { onUnmounted } from 'vue'
import { agentdService } from '@/api/services/agentd.service'
import { useWorktreeActionsStore } from '@/stores/worktreeActions'

/**
 * A tab closed just before the app quit never had its worktree tidied: that happens once its
 * machine answers again.
 */
export const usePendingWorktreeTidies = () => {
  const worktrees = useWorktreeActionsStore()
  const stop = agentdService.onReady((machines) => worktrees.runDueOn(machines))
  onUnmounted(stop)
}
