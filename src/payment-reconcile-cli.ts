/**
 * Operator reconciliation for paid attempts whose settlement is not proven.
 *
 * Run inside the container, for example:
 *   docker exec "$VW_ACTIVE_CONTAINER" node dist/payment-reconcile-cli.js list
 *   docker exec "$VW_ACTIVE_CONTAINER" node dist/payment-reconcile-cli.js settled <jobId> --tx <hash> --network <caip2>
 *   docker exec "$VW_ACTIVE_CONTAINER" node dist/payment-reconcile-cli.js unpaid <jobId> --evidence "<authoritative proof>"
 *
 * `settled` needs proof tied to the exact authorization (payer and nonce on
 * EVM, the exact signed transaction on Solana): a request sent just before the
 * settle deadline can land after it, so a time window is not proof. It releases
 * the held report once (a legacy row is queued instead, and
 * the running service picks it up within a minute). `unpaid` is only for authoritative proof that the payment
 * never settled and can no longer settle (for example an EVM authorization
 * that is unused after its validBefore time). A timeout, a generic error or a
 * missing lookup is not proof. The job then fails and its key is released.
 */

import { JobStore } from './db.js'
import { settlementEvidenceProblem } from './payment/settlement.js'

function arg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

export function runReconcile(argv: string[], store: JobStore, out: (line: string) => void): number {
  const [command, jobId, ...rest] = argv
  if (command === 'list') {
    const rows = store.listUnresolvedPayments()
    if (rows.length === 0) out('No unresolved payments.')
    for (const job of rows) {
      out(JSON.stringify({
        id: job.id,
        kind: job.kind,
        url: job.url,
        createdAt: new Date(job.createdAt).toISOString(),
        state: job.settlementState,
        network: job.settlementNetwork,
        paymentId: /^pid_[a-f0-9]{64}$/.test(job.paymentId ?? '') ? job.paymentId : undefined,
        settleDeadline: job.settleDeadline ? new Date(job.settleDeadline).toISOString() : null,
        authorizationExpiresAt: job.authorizationExpiresAt ? new Date(job.authorizationExpiresAt).toISOString() : null,
        note: job.settlementNote,
        idempotencyKeyBound: Boolean(job.idempotencyKey),
      }))
    }
    return 0
  }
  if (!jobId || (command !== 'settled' && command !== 'unpaid')) {
    out('Usage: list | settled <jobId> --tx <hash> --network <caip2> | unpaid <jobId> --evidence "<proof>"')
    return 2
  }
  const job = store.getJob(jobId)
  if (!job || (job.settlementState !== 'unknown' && job.settlementState !== 'settling')) {
    out(`Job ${jobId} is not an unresolved payment.`)
    return 1
  }
  if (job.settlementState === 'settling') {
    // The service may still be waiting on the facilitator for this payment.
    // Its outcome is recorded automatically, or it becomes unknown on restart.
    out(`Job ${jobId} is still settling; wait until list shows it as unknown.`)
    return 1
  }
  if (command === 'settled') {
    const tx = arg(rest, '--tx')
    const network = arg(rest, '--network') ?? job.settlementNetwork ?? ''
    if (!tx || !network) {
      out('settled requires --tx <transaction hash or signature> and --network <caip2>.')
      return 2
    }
    const problem = settlementEvidenceProblem(job.settlementNetwork ?? network, network, tx)
    if (problem) {
      out(`Refused: ${problem === 'settle_network_mismatch' ? `the payment was authorized on ${job.settlementNetwork}, not ${network}` : 'the transaction id is not valid for that network'}.`)
      return 2
    }
    const usedBy = store.settlement.transactionUsedBy(network, tx, jobId)
    if (usedBy) {
      out(`Refused: transaction ${tx} already settled job ${usedBy}; one transaction pays for one job.`)
      return 2
    }
    if (!store.recordSettlement(jobId, { network, transaction: tx })) {
      out(`Job ${jobId} could not be recorded as settled.`)
      return 1
    }
    out(`Recorded settlement for ${jobId}; the job is now ${store.getJob(jobId)?.status ?? 'unknown'}.`)
    return 0
  }
  const evidence = arg(rest, '--evidence')
  if (!evidence || evidence.trim().length < 20) {
    out('unpaid requires --evidence describing authoritative proof (at least 20 characters).')
    return 2
  }
  if (job.settleDeadline != null && Date.now() < job.settleDeadline) {
    out('Refused: the dispatch deadline has not passed. After it passes, verify the authorization’s actual expiry and finalized chain evidence.')
    return 1
  }
  if (job.authorizationExpiresAt != null && Date.now() <= job.authorizationExpiresAt) {
    out('Refused: the verified authorization has not expired. A finalized ledger check is still required after expiry.')
    return 1
  }
  if (!store.markSettlementRejected(jobId, evidence.trim())) {
    out(`Job ${jobId} could not be marked unpaid.`)
    return 1
  }
  out(`Marked ${jobId} unpaid; its idempotency key is released.`)
  return 0
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const store = new JobStore(process.env['DB_PATH'] ?? './data/vw.db')
  store.init()
  try {
    process.exitCode = runReconcile(process.argv.slice(2), store, (line) => console.info(line))
  } finally {
    store.close()
  }
}
