import { describe, expect, it, vi } from 'vitest'
import { assertEnvExposure, checkEnvExposure, envExposure } from '../env-guard'

// What the deployment's environment must not hold.
// ================================================
// The server reads the quoter, runner and distributor keys and nothing else.
// An issuer or deploy key pasted in with the rest of .env.local, or a secret
// given a NEXT_PUBLIC_ name, widens what a compromised server or any browser
// gets. Names are reported; values never are.

const SEED = 'S' + 'A'.repeat(55)

describe('envExposure', () => {
  it('is clean for what the server is meant to hold', () => {
    expect(
      envExposure({
        VAULT_QUOTER_SECRET: SEED,
        LUSD_DISTRIBUTOR_SECRET: SEED,
        DATABASE_URL: 'postgresql://u:p@host:6543/postgres',
        NEXT_PUBLIC_LUSD_ISSUER: 'G' + 'A'.repeat(55),
        NEXT_PUBLIC_RPC_URL: 'https://soroban-testnet.stellar.org',
        LUSD_ISSUER_SECRET: '',
      }),
    ).toEqual({ operatorSecrets: [], publicSecrets: [] })
  })

  it('names operator-only keys set on the server', () => {
    expect(envExposure({ LUSD_ISSUER_SECRET: SEED, VAULT_DEPLOY_SECRET: SEED }).operatorSecrets).toEqual([
      'LUSD_ISSUER_SECRET',
      'VAULT_DEPLOY_SECRET',
    ])
  })

  it('names a secret given a NEXT_PUBLIC_ name', () => {
    expect(
      envExposure({
        NEXT_PUBLIC_QUOTER: SEED,
        NEXT_PUBLIC_DB: 'postgresql://user:pw@db.example.com:5432/x',
        NEXT_PUBLIC_SUPABASE_KEY: 'sb_secret_abc',
      }).publicSecrets,
    ).toEqual(['NEXT_PUBLIC_DB', 'NEXT_PUBLIC_QUOTER', 'NEXT_PUBLIC_SUPABASE_KEY'])
  })
})

describe('at start', () => {
  it('refuses to start on the public network, naming the variable and not its value', () => {
    expect(() => assertEnvExposure({ LBTC_ISSUER_SECRET: SEED }, true)).toThrow(/LBTC_ISSUER_SECRET/)
    try {
      assertEnvExposure({ LBTC_ISSUER_SECRET: SEED }, true)
    } catch (e: any) {
      expect(e.message).not.toContain(SEED)
    }
  })

  it('warns on testnet and starts', () => {
    const warn = vi.fn()
    assertEnvExposure({ LUSD_ISSUER_SECRET: SEED }, false, warn)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0][0]).toContain('LUSD_ISSUER_SECRET')
  })
})

describe('checkEnvExposure', () => {
  it('pages while the variable is there', () => {
    const alert = checkEnvExposure({ BACKUP_SETTLE_SECRET: SEED })
    expect(alert?.severity).toBe('critical')
    expect(alert?.message).toContain('BACKUP_SETTLE_SECRET')
    expect(alert?.message).not.toContain(SEED)
  })

  it('is quiet when it is not', () => {
    expect(checkEnvExposure({})).toBeNull()
  })
})
