export const WORKBENCH_API_PREFIX = '/qask/api'
export const WORKBENCH_API_PREFIXES = [WORKBENCH_API_PREFIX, '/multipane/api'] as const

/** The Qask mount already supplies the namespace; retain narrower feature names. */
export function workbenchApiMethod(method: string): string {
  return method.replace(/^comparison\./, '')
}

/** Recognize the canonical mount and the mount used by installed legacy clients. */
export function workbenchApiPrefix(pathname: string) {
  return WORKBENCH_API_PREFIXES.find(prefix => pathname.startsWith(prefix + '/'))
}
