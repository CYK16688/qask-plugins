import { liveCheckoutOptions } from './git-checkout.js'
import { runGitText } from './safe-git.js'

const hintKeys = '^(branch\\..*\\.(remote|pushremote|merge)|remote\\..*\\.(url|pushurl|push|mirror)|remote\\.pushdefault|push\\.default)$'
const safeName = /^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/

export async function pushHintFor(root: string, branch: string | undefined): Promise<string | undefined> {
  if (!branch || !safeName.test(branch)) return
  const raw = await runGitText(root, ['config', '--null', '--get-regexp', hintKeys], liveCheckoutOptions).catch(() => '')
  const config = new Map<string, string>()
  const remotes = new Set<string>()
  for (const row of raw.split('\0').slice(0, -1)) {
    const index = row.indexOf('\n')
    if (index < 0) return
    const key = row.slice(0, index)
    // Multiple destinations or competing config scopes require a manual choice.
    if (config.has(key)) return
    config.set(key, row.slice(index + 1))
    const match = /^remote\.(.+)\.url$/.exec(key)
    if (match) remotes.add(match[1])
  }
  const upstream = config.get(`branch.${branch}.remote`)
  const merge = config.get(`branch.${branch}.merge`)
  const remote = config.get(`branch.${branch}.pushremote`) ?? config.get('remote.pushdefault') ??
    upstream ?? (remotes.size === 1 ? [...remotes][0] : undefined)
  if (!remote || !safeName.test(remote) || !remotes.has(remote) ||
      config.has(`remote.${remote}.push`) || config.has(`remote.${remote}.mirror`)) return

  const mode = config.get('push.default')?.toLowerCase() ?? 'simple'
  const source = 'refs/heads/' + branch
  let destination = source
  if (mode === 'upstream' || mode === 'tracking') {
    if (upstream !== remote || !merge?.startsWith('refs/heads/') || !safeName.test(merge.slice('refs/heads/'.length))) return
    destination = merge
  } else if (mode === 'simple') {
    if (merge && (!upstream || (upstream === remote && merge !== source))) return
  } else if (mode !== 'current') return
  return `git push -- ${remote} ${source}:${destination}`
}
