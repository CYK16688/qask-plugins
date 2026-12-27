import type { ComparisonMainlineVerification } from './comparison-types.js'

export interface TestCheckoutVersion {
  root: string
  repositoryIdentity: string
  branch: string
  head: string
  contentFingerprint: string
}

export interface TestCheckoutWitness {
  sessionId: string
  callId: string
  command: string
  cwd: string
  exitCode: number
  checkout: TestCheckoutVersion
}

/** Historical session-log record. Current DSH writes checkout witnesses to app storage. */
export const TEST_CHECKOUT_RECORD = 'plugin:dsh-multipane/test-checkout'

export interface TestEvidence {
  command: string
  output: string
  status: 'passed' | 'failed' | 'running' | 'reported'
  provenance?: {
    sessionId?: string
    cwd?: string
    turn: number
    callSeq?: number
    resultSeq?: number
    exitCode?: number
    checkout?: TestCheckoutVersion
    standalone: boolean
  }
  note?: string
}

/** Reject flags that can make a test launcher succeed without running its suite.
 * Keep runner-specific aliases scoped: for example, pytest -v is a real test. */
export function skipsTestExecution(command: string): boolean {
  command = command.trim()
  // Introspection and dry runs can succeed without executing a single test.
  if (/(?:^|\s)['"]?(?:--(?:help|version|list[-A-Za-z]*|collect-only|co|dry-run|enumerate-tests|showConfig|showBuildSettings)|-help|-version|-showBuildSettings|-list|-h|-V|-DskipTests(?:=true)?|-Dmaven\.test\.skip(?:=true)?)['"]?(?=\s|$|=)/.test(command)) return true
  if (/^(?:npx\s+)?(?:vitest|jest)\s+(?:list|help|--listTests)\b/.test(command)) return true
  const invocation = command.trim().replace(/(['"])(-[\w.-]+)\1/g, '$2')
  const flags = invocation.split(/\s--(?:\s|$)/, 1)[0]
  if (/^(?:npm|pnpm|yarn|bun)\s/.test(flags) && /\s(?:-v|--versions)(?=\s|$|=)/.test(flags)) return true
  if (/^(?:g?make)\s/.test(flags) &&
      /\s(?:--(?:just-print|recon|question|touch)|-[a-zA-Z]*[nqt][a-zA-Z]*)(?=\s|$)/.test(flags)) return true
  if (/^cargo\s+test\b/.test(invocation) && /\s--no-run(?:\s|$)/.test(invocation)) return true
  if (/^ctest\b/.test(invocation) && /\s(?:-N|--show-only)(?:\s|$|=)/.test(invocation)) return true
  if (/^go\s+test\b/.test(invocation) && /\s-(?:c|n|list)(?:\s|$|=)/.test(invocation)) return true
  return false
}

// Optional scripts can still execute and fail. A zero exit alone is inconclusive.
export function optionalTestScript(command: string): boolean {
  const flags = command.trim().replace(/(['"])(-[\w.-]+)\1/g, '$2').split(/\s--(?:\s|$)/, 1)[0]
  return /^(?:npm|pnpm|yarn|bun)\s/.test(flags) &&
    /\s--(?:if-present|ignore-scripts)(?:=true)?(?=\s|$)/.test(flags)
}

function invalidCheck(command: string, exitCode?: number): boolean {
  return skipsTestExecution(command) || (!exitCode && optionalTestScript(command))
}

// Apply on read as well as refresh so a closed or unavailable session cannot
// keep an old "passed" badge for a command which never ran its suite.
export function filterSkippedChecks(verification: ComparisonMainlineVerification, preset?: string): ComparisonMainlineVerification {
  const checks = verification.checks?.filter(check => !invalidCheck(check.command, check.exitCode))
  const skipped = invalidCheck(verification.evidence?.command ?? verification.command ?? '',
    verification.evidence?.provenance?.exitCode)
  if (!skipped && checks?.length === verification.checks?.length) return verification
  const failed = checks?.some(check => check.exitCode !== 0)
  if (skipped) {
    return {...verification, checks, command: preset, status: failed ? 'failed' : 'pending',
      evidence: undefined, verifiedAt: undefined}
  }
  return {...verification, checks, status: verification.status === 'pending' ? 'pending' :
    failed ? 'failed' : verification.evidence?.provenance?.exitCode === 0 ? 'passed' : 'pending'}
}

/** Saved records from older versions can contain a status inferred from the tool alone. */
export function verifiedTestStatus(test: TestEvidence): TestEvidence['status'] {
  if (test.status !== 'passed' && test.status !== 'failed') return test.status
  const code = test.provenance?.exitCode
  return !invalidCheck(test.command, code) && test.provenance?.standalone && typeof code === 'number' && Number.isSafeInteger(code) &&
    (test.status === 'passed' ? code === 0 : code > 0 && code <= 255)
    ? test.status : 'reported'
}
