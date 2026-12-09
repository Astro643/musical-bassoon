// Self-service data deletion. Anything still running is cancelled first (and its sandbox and browser session shut
// down), so deleting history or an account never leaves a run working on a server for someone who has left.
import { activeRunIdsFor, deleteAccountData, deleteFinishedRunsFor, requestRunCancel } from "./db.ts"
import { endRunBox } from "./box.ts"
import { closeBrowserTab } from "./agent-tools.ts"
import { resolveRunControl } from "./runner.ts"
import { composioEnabled } from "./composio-config.ts"

async function stopActiveRuns(userId: string) {
  for (const runId of await activeRunIdsFor(userId)) {
    await requestRunCancel(runId)
    resolveRunControl(runId) // wakes a run that is waiting for an approval
    closeBrowserTab(runId)
    await endRunBox(runId).catch(() => {})
  }
}

// Deletes every run (prompts, plans, step logs, results). Returns how many were removed.
export async function deleteRunHistory(userId: string): Promise<number> {
  await stopActiveRuns(userId)
  return deleteFinishedRunsFor(userId)
}

// Deletes the account and everything stored for it.
export async function deleteAccount(userId: string, email: string): Promise<void> {
  await stopActiveRuns(userId)
  // Connected apps hold sign-in tokens at Composio. They are removed first, and if that fails the deletion stops here
  // (the person sees "nothing was removed; try again") rather than leaving tokens behind for an account that is gone.
  if (composioEnabled()) {
    const { deleteAllConnections } = await import("./composio.ts")
    try {
      await deleteAllConnections(userId)
    } catch {
      await deleteAllConnections(userId) // one more try; a second failure propagates
    }
  }
  await deleteAccountData(userId, email)
}
