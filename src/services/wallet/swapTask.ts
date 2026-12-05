/**
 * Swap funds between two wallet mints (optionally across units) — a lightning round-trip
 * the wallet runs against itself: the target mint issues a mint quote (invoice), the
 * source mint melts ecash to pay it.
 *
 * Composed from the existing lifecycle APIs, so no core wallet logic changes and history
 * records exactly what happened: a TOPUP at the target and a TRANSFER at the source.
 *
 *   prepareSwap  Topup.prepare (mint quote) → source melt quote for its invoice →
 *                Transfer.prepare (proofs reserved, exact input fees known).
 *   executeSwap  Topup.execute (watcher armed) → Transfer.execute (melt) → wait for the
 *                topup to mint.
 *   cancelSwap   Transfer.cancel (proofs released) + Topup.cancel.
 *   maxSwapAmount  probes quotes to find the largest receivable amount.
 *
 * Failure matrix (executeSwap), after waiting for the async melt to settle:
 *   melt PAID, topup minted      → COMPLETED
 *   melt PAID, mint not yet      → PENDING; the topup watcher / pending sweep mints it
 *   melt PENDING or unknown      → PENDING; both resolved by the existing sweeps
 *   melt UNPAID (confirmed)      → ERROR; transfer proofs restored, topup cancelled
 *
 * The topup is cancelled ONLY when the source mint confirms the melt quote UNPAID: a
 * cancelled topup whose invoice did get paid needs a manual quote recovery, while a
 * needlessly open one just expires.
 */
import {when} from 'mobx'
import {MeltQuoteState, Wallet as CashuWallet} from '@cashu/cashu-ts'
import {rootStoreInstance} from '../../models'
import {MintBalance} from '../../models/Mint'
import {TransactionStatus} from '../../models/Transaction'
import {log} from '../logService'
import {SyncQueue} from '../syncQueueService'
import {ValidationError} from '../../utils/AppError'
import {MintUnit} from './currency'
import type {PreparedTopupData} from './operations/topupOperationApi'
import type {PreparedTransferData} from './operations/transferOperationApi'
import {markTransferFailed} from './transferTask'

// Lazy, like transferTask: the operations modules sit in an import cycle with the stores.
const ops = async () => ({
    ...(await import('./operations/topupOperationApi')),
    ...(await import('./operations/transferOperationApi')),
    ...(await import('./operations/mintOperations')),
})

const {proofsStore, transactionsStore, walletStore} = rootStoreInstance

/** How long executeSwap waits for each leg to settle before reporting PENDING. */
const MELT_WAIT_MS = 60 * 1000
const TOPUP_WAIT_MS = 30 * 1000

export interface PreparedSwap {
    topup: PreparedTopupData
    transfer: PreparedTransferData
    /** Target receives, in the target unit. */
    amountToReceive: number
    /** Melt amount at the source, in the source unit. */
    meltAmount: number
    /** Lightning fee reserve, source unit. Unused part returns as change. */
    feeReserve: number
    /** Mint input fees (+ any preemptive swap fee), source unit. */
    inputFee: number
    /** The earlier of the invoice and the melt quote expiry. */
    expiresAt: Date
}

export type SwapOutcome =
    | {status: 'COMPLETED'; feePaid: number}
    | {status: 'PENDING'}
    | {status: 'ERROR'; message?: string}

/**
 * Runs `fn` in the wallet's SyncQueue, serialized with every other proof operation —
 * the same queue transferQueueAwaitable uses. The queue's result hook expects a task
 * result shape, hence the wrapper.
 */
async function inQueue<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const result = await SyncQueue.addPrioritizedTask(`${name}-${Date.now()}`, async () => ({
        taskFunction: name,
        message: '',
        value: await fn(),
    }))
    return (result as {value: T}).value
}

/** Fresh balance — the screen's copy may predate the last balance change. */
function freshBalance(mintUrl: string): MintBalance {
    const balance = proofsStore.getMintBalance(mintUrl)
    if (!balance) throw new ValidationError('Could not find mint balance', {mintUrl})
    return balance
}

export async function prepareSwap(params: {
    sourceMintUrl: string
    sourceUnit: MintUnit
    destMintUrl: string
    destUnit: MintUnit
    /** Target receives, in destUnit. */
    amount: number
    memoTo: string
    memoFrom: string
}): Promise<PreparedSwap> {
    const {sourceMintUrl, sourceUnit, destMintUrl, destUnit, amount, memoTo, memoFrom} = params
    const {TopupOperationApi, TransferOperationApi} = await ops()

    const topup = await TopupOperationApi.prepare({
        mintBalance: freshBalance(destMintUrl),
        amount,
        unit: destUnit,
        memo: memoFrom,
        method: {method: 'bolt11', options: {}},
    })

    let transferId: number | undefined
    try {
        const meltQuote = await walletStore.createLightningMeltQuote(sourceMintUrl, sourceUnit, topup.encodedInvoice)

        const transfer = await inQueue('swapPrepareTask', () =>
            TransferOperationApi.prepare({
                mintBalance: freshBalance(sourceMintUrl),
                amount: meltQuote.amount.toNumber(),
                unit: sourceUnit,
                memo: memoTo,
                method: {
                    method: 'bolt11',
                    options: {encodedInvoice: topup.encodedInvoice, meltQuote, invoiceExpiry: topup.expiresAt},
                },
            }),
        )
        transferId = transfer.transactionId

        const quoteExpiry = new Date(meltQuote.expiry * 1000)
        return {
            topup,
            transfer,
            amountToReceive: amount,
            meltAmount: transfer.amountToTransfer,
            feeReserve: transfer.feeReserve,
            inputFee: transfer.meltFeeReserve,
            expiresAt: quoteExpiry < topup.expiresAt ? quoteExpiry : topup.expiresAt,
        }
    } catch (e: any) {
        // Nothing was paid: drop the open mint quote, stamp a transfer draft prepare
        // created before failing (e.g. insufficient balance).
        markTransferFailed(transferId, e)
        await TopupOperationApi.cancel(topup.transactionId).catch(ce =>
            log.error('[prepareSwap] Topup cancel failed', {error: ce.message}),
        )
        throw e
    }
}

export async function cancelSwap(prepared: PreparedSwap) {
    const {TopupOperationApi, TransferOperationApi} = await ops()
    // Each independently: a failure of one must not keep the other open.
    await TransferOperationApi.cancel(prepared.transfer.transactionId).catch(e =>
        log.error('[cancelSwap] Transfer cancel failed', {error: e.message}),
    )
    await TopupOperationApi.cancel(prepared.topup.transactionId).catch(e =>
        log.error('[cancelSwap] Topup cancel failed', {error: e.message}),
    )
}

/**
 * `onInProgress` fires when the source mint accepts the melt but answers PENDING (the
 * usual async case), so the screen can show "in progress" right away, as TransferScreen
 * does, while this keeps waiting for the final outcome.
 */
export async function executeSwap(prepared: PreparedSwap, onInProgress?: () => void): Promise<SwapOutcome> {
    const {topup, transfer} = prepared
    const {TopupOperationApi, TransferOperationApi} = await ops()

    // Arm the target's watcher first, so the payment is picked up however it lands.
    await TopupOperationApi.execute(topup)

    let failure: string | undefined
    try {
        const settled = await inQueue('swapExecuteTask', () => TransferOperationApi.execute(transfer))
        if (settled.status === TransactionStatus.PENDING) onInProgress?.()
    } catch (e: any) {
        markTransferFailed(transfer.transactionId, e)
        failure = e.message
    }

    // The melt is sent preferAsync: the mint usually answers PENDING at once and the
    // transfer's own watcher settles it moments later. Wait for that, not the first answer.
    const transferStatus = await waitForStatus(transfer.transactionId, MELT_WAIT_MS)

    let meltPaid = transferStatus === TransactionStatus.COMPLETED || transferStatus === TransactionStatus.RECOVERED
    if (!meltPaid && transferStatus !== undefined) {
        // Failed per the wallet — but only the source mint's quote state may release the
        // topup (see header): an ERROR stamp can also sit on a melt still in flight.
        let meltState: MeltQuoteState | undefined
        try {
            meltState = (await walletStore.checkLightningMeltQuote(transfer.mintUrl, transfer.resolved.quoteId)).state
        } catch (ce: any) {
            log.warn('[executeSwap] Melt quote re-check failed', {error: ce.message})
        }
        if (meltState === MeltQuoteState.UNPAID) {
            await TopupOperationApi.cancel(topup.transactionId).catch(ce =>
                log.error('[executeSwap] Topup cancel failed', {error: ce.message}),
            )
            return {status: 'ERROR', message: failure}
        }
        meltPaid = meltState === MeltQuoteState.PAID
    }
    if (!meltPaid) return {status: 'PENDING'}

    await requestTopupCheck(topup.transactionId)
    if ((await waitForStatus(topup.transactionId, TOPUP_WAIT_MS)) !== TransactionStatus.COMPLETED) {
        return {status: 'PENDING'}
    }
    return {status: 'COMPLETED', feePaid: transactionsStore.findById(transfer.transactionId)?.fee ?? 0}
}

/** Ask for the topup check now (the watcher may lag behind the paid melt). */
async function requestTopupCheck(topupId: number) {
    const tx = transactionsStore.findById(topupId)
    if (!tx) return
    const {MintOperationService} = await ops()
    // Through the queue, never a direct refresh: the watcher enqueues the same check, and
    // two concurrent finalizes would mint twice. A duplicate queued check is a no-op.
    MintOperationService.enqueuePendingTopupCheck(tx, true)
}

/**
 * Status once the transaction leaves its in-flight states, or undefined on timeout.
 * Reads the store map directly: findById may load from SQLite, a write not allowed
 * inside a reaction.
 */
async function waitForStatus(transactionId: number, timeout: number): Promise<TransactionStatus | undefined> {
    const status = () => transactionsStore.transactionsMap.get(String(transactionId))?.status
    try {
        await when(
            () => {
                const s = status()
                return s !== TransactionStatus.PENDING && s !== TransactionStatus.EXECUTING
            },
            {timeout},
        )
    } catch {
        return undefined
    }
    return status()
}

/**
 * Largest amount the target can receive (in destUnit) that the source can pay in full.
 *
 * The wallet has no rate between arbitrary units (usd→eur), so it asks the mints: probe
 * a mint quote + melt quote, scale the amount by budget / cost, and repeat until the cost
 * fits and stops growing. Budget = balance minus input fees on ALL the source proofs —
 * which is what a max melt spends. Probe mint quotes are never paid and just expire.
 */
export async function maxSwapAmount(params: {
    sourceMintUrl: string
    sourceUnit: MintUnit
    destMintUrl: string
    destUnit: MintUnit
}): Promise<number> {
    const {sourceMintUrl, sourceUnit, destMintUrl, destUnit} = params

    const proofs = proofsStore.getByMint(sourceMintUrl, {state: 'UNSPENT', unit: sourceUnit})
    const balance = proofs.reduce((sum, p) => sum + p.amount, 0)
    const wallet = (await walletStore.getWallet(sourceMintUrl, sourceUnit, {withSeed: false})) as CashuWallet
    const budget = balance - wallet.getFeesForProofs(proofs).toNumber()
    if (budget <= 0) return 0

    const cost = async (amount: number) => {
        const {encodedInvoice} = await walletStore.createLightningMintQuote(destMintUrl, destUnit, amount)
        const melt = await walletStore.createLightningMeltQuote(sourceMintUrl, sourceUnit, encodedInvoice)
        return melt.amount.toNumber() + melt.fee_reserve.toNumber()
    }

    // Same unit: the budget itself is a close first guess. Across units the rate is
    // unknown, so probe with a nominal amount and let the scaling find the range.
    let amount = sourceUnit === destUnit ? budget : 1000
    let best = 0
    // ponytail: 6 probes (12 requests) bound the search; fee steps can leave it a unit short of the true max.
    for (let i = 0; i < 6 && amount > 0; i++) {
        const c = await cost(amount)
        if (c <= budget) best = Math.max(best, amount)
        let next = Math.floor((amount * budget) / c)
        if (c > budget && next >= amount) next = amount - 1
        if (next === amount || next <= best) break
        amount = next
    }
    log.debug('[maxSwapAmount]', {balance, budget, best})
    return best
}
