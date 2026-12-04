// What this server's environment must not hold.
// =============================================
// The threat model (docs/SECURITY-REVIEW.md §3) says a compromised server gets
// the quoter key, the runner key, the distributor key and the database, and
// nothing else. That holds only while the deployment's environment holds
// nothing else, and `.env.local` is where an operator keeps every key, so the
// easy way to break it is to paste the whole file into the deployment.
//
// Two mistakes are caught here:
//   - a key only an operator's machine uses: the issuers (mint without limit),
//     the deploy key, the backup runner's key (whose point is another host).
//     Nothing in this application reads any of them.
//   - a secret behind NEXT_PUBLIC_, which Next inlines into the browser bundle:
//     a Stellar secret seed, a connection string with its password, or a
//     provider's secret key.
//
// On the public network the server refuses to start with either. On testnet it
// says so at start and the monitor keeps saying so until the variable is gone.

import type { Alert } from './monitor/notify'

export const OPERATOR_ONLY_SECRETS = [
  'LUSD_ISSUER_SECRET',
  'LBTC_ISSUER_SECRET',
  'VAULT_DEPLOY_SECRET',
  'BACKUP_SETTLE_SECRET',
] as const

const SECRET_SHAPES = [
  /^S[A-Z2-7]{55}$/, // Stellar secret seed
  /^postgres(ql)?:\/\/[^:/@\s]+:[^@\s]+@/, // connection string with a password
  /^sb_secret_/, // Supabase secret key
  /^AIza[0-9A-Za-z_-]{35}$/, // Google API key
  /^re_[A-Za-z0-9_]{20,}$/, // Resend API key
  /^https:\/\/hooks\.slack\.com\//, // Slack webhook
]

export interface EnvExposure {
  /** Operator-only keys present in this server's environment. */
  operatorSecrets: string[]
  /** NEXT_PUBLIC_ variables whose value is shaped like a secret. */
  publicSecrets: string[]
}

/** Names only, never values. Pure. */
export function envExposure(env: Record<string, string | undefined>): EnvExposure {
  const operatorSecrets = OPERATOR_ONLY_SECRETS.filter((n) => (env[n] ?? '').trim() !== '')
  const publicSecrets = Object.keys(env)
    .filter((n) => n.startsWith('NEXT_PUBLIC_'))
    .filter((n) => SECRET_SHAPES.some((re) => re.test((env[n] ?? '').trim())))
    .sort()
  return { operatorSecrets: [...operatorSecrets], publicSecrets }
}

function describe(x: EnvExposure): string {
  const parts: string[] = []
  if (x.operatorSecrets.length > 0) {
    parts.push(
      `${x.operatorSecrets.join(', ')} ${x.operatorSecrets.length === 1 ? 'is' : 'are'} set in the server's ` +
        'environment, and nothing on the server reads them: remove them from the deployment and keep them ' +
        'on an operator machine',
    )
  }
  if (x.publicSecrets.length > 0) {
    parts.push(
      `${x.publicSecrets.join(', ')} ${x.publicSecrets.length === 1 ? 'holds' : 'hold'} a secret behind ` +
        'NEXT_PUBLIC_, which is inlined into the browser bundle: rotate it, then move it to a server-only name',
    )
  }
  return parts.join('. ')
}

/** The monitor's alert while the environment holds what it must not. */
export function checkEnvExposure(env: Record<string, string | undefined> = process.env): Alert | null {
  const x = envExposure(env)
  if (x.operatorSecrets.length === 0 && x.publicSecrets.length === 0) return null
  return {
    severity: 'critical',
    title: 'Deployment environment holds keys it must not',
    message: describe(x),
  }
}

/**
 * At start: refuse on the public network, warn elsewhere. Throws with names
 * only, so the refusal itself never prints a key into the logs.
 */
export function assertEnvExposure(
  env: Record<string, string | undefined>,
  isPublicNetwork: boolean,
  warn: (msg: string) => void = console.error,
): void {
  const x = envExposure(env)
  if (x.operatorSecrets.length === 0 && x.publicSecrets.length === 0) return
  const msg = `env-guard: ${describe(x)}`
  if (isPublicNetwork) throw new Error(msg)
  warn(msg)
}
