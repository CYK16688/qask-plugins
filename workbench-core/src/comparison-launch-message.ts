/**
 * The commit the plugin writes before creating worktrees. The subject follows this
 * repository's history: an imperative English sentence, no prefix and no trailing period.
 * Git records the time itself, so the message carries only the intent.
 */
export const LAUNCH_COMMIT_MESSAGE = 'Save uncommitted changes before creating worktrees'
