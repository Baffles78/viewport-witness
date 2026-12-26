/**
 * Scripted offline facilitator for paid-path tests. Install it with
 *   vi.mock('../src/cdp/facilitator.js', async () => (await import('./helpers/paid-facilitator.js')).facilitatorModule)
 * Nothing here touches a network, wallet or real payment.
 */
import { getBase58Decoder } from '@solana/kit'

export type Verify = { isValid: boolean; invalidReason?: string }
export type Settle = { success: boolean; transaction: string; network: string; errorReason?: string }

/** A well-formed synthetic transaction id for the network (never a real one). */
export const SETTLED_TX = (network: string): string =>
  network.startsWith('solana:') ? getBase58Decoder().decode(new Uint8Array(64).fill(94)) : `0x${'5e'.repeat(32)}`

export const fac = {
  verify: async (): Promise<Verify> => ({ isValid: true }),
  settle: async (_p: unknown, r: { network: string }): Promise<Settle> => ({
    success: true, transaction: SETTLED_TX(r.network), network: r.network,
  }),
  verifyCalls: 0,
  settleCalls: 0,
}

export function resetFacilitator(): void {
  fac.verify = async () => ({ isValid: true })
  fac.settle = async (_p, r) => ({ success: true, transaction: SETTLED_TX(r.network), network: r.network })
  fac.verifyCalls = 0
  fac.settleCalls = 0
}

export const facilitatorModule = {
  CDP_FACILITATOR_URL: 'https://facilitator.invalid',
  createCdpFacilitatorClient: (options?: { beforeSend?: () => void }) => ({
    async getSupported() {
      return {
        kinds: [
          { x402Version: 2, scheme: 'exact', network: 'eip155:8453' },
          {
            x402Version: 2, scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
            extra: { feePayer: '2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4' },
          },
        ],
        extensions: [],
        signers: {},
      }
    },
    async verify(p: unknown, r: unknown) {
      fac.verifyCalls++
      return fac.verify(p as never, r as never)
    },
    async settle(p: unknown, r: { network: string }) {
      options?.beforeSend?.()
      fac.settleCalls++
      return fac.settle(p, r)
    },
  }),
}
