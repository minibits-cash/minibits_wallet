/**
 * Swaps spendable ecash with its mints, so that every proof ends up derived from this
 * wallet's own seed.
 *
 * Needed when ecash was recovered from another seed phrase that the wallet could not take
 * over: the recovered proofs are not backed up by the seed the wallet keeps.
 *
 * Every batch runs under its own reservation: a definitive failure returns the proofs to
 * UNSPENT, an unknown outcome is settled by the interrupted-operation resolver.
 */
import {normalizeProofAmounts, OperationCounters, Token, Wallet as CashuWallet} from '@cashu/cashu-ts'
import {rootStoreInstance} from '../../../models'
import {Proof} from '../../../models/Proof'
import {Transaction, TransactionData, TransactionStatus, TransactionType} from '../../../models/Transaction'
import {translate} from '../../../i18n'
import {log} from '../../logService'
import {Database} from '../../sqlite'
import {CashuUtils} from '../../cashu/cashuUtils'
import {MintUnit} from '../currency'
import {createQueueAwaitable} from '../queueHelper'
import {MAX_SWAP_INPUT_SIZE, SWAP_ALL_TASK, WalletTaskResult} from '../types'
import {WalletUtils} from '../utils'
import {InterruptedOperationService} from './interruptedOperations'

const {mintsStore, proofsStore, transactionsStore, walletStore} = rootStoreInstance

export interface SwapAllResult extends WalletTaskResult {
    /** Secrets of unspent proofs that could not be swapped. Pass them back in to retry. */
    remaining: string[]
}

/** @param secrets proofs to swap, defaults to everything the wallet holds */
const swapAllTask = async function (secrets?: string[]): Promise<SwapAllResult> {
    // An earlier attempt may have ended without an answer from the mint
    await InterruptedOperationService.resolveInterruptedOperationsTask()

    const toSwap = secrets ?? _notSpent([...proofsStore.proofs.keys()]).map(p => p.secret)

    const groups = new Map<string, Proof[]>()
    for (const proof of _notSpent(toSwap)) {
        if (proof.state !== 'UNSPENT') continue
        const key = `${proof.mintUrl}|${proof.unit}`
        groups.set(key, [...(groups.get(key) ?? []), proof])
    }

    for (const proofs of groups.values()) {
        for (let i = 0; i < proofs.length; i += MAX_SWAP_INPUT_SIZE) {
            try {
                const isSettled = await _swapBatch(proofs.slice(i, i + MAX_SWAP_INPUT_SIZE))
                // Next batch would derive from counters the unsettled one may have used
                if (!isSettled) break
            } catch (e: any) {
                log.warn('[swapAllTask] Batch failed', {mintUrl: proofs[0].mintUrl, error: e.message})
            }
        }
    }

    const remaining = _notSpent(toSwap).map(p => p.secret)

    return {
        taskFunction: SWAP_ALL_TASK,
        message: `Swapped ${toSwap.length - remaining.length} of ${toSwap.length} proofs.`,
        remaining,
    }
}

/** @returns false if the outcome is unknown and the proofs stay held for the resolver */
async function _swapBatch(batch: Proof[]): Promise<boolean> {
    const {mintUrl} = batch[0]
    const unit = batch[0].unit as MintUnit

    if (!mintsStore.findByUrl(mintUrl)) return true

    const wallet = (await walletStore.getWallet(mintUrl, unit, {withSeed: true})) as CashuWallet
    if (wallet.getFeesForProofs(batch).toNumber() >= CashuUtils.getProofsAmount(batch)) return true

    const token = {
        mint: mintUrl,
        unit,
        proofs: normalizeProofAmounts(batch.map(({id, amount, secret, C}) => ({id, amount, secret, C}))),
    } as Token

    // Ecash does not leave the wallet, so only the mint's fee changes the balance.
    // SEND, because a lost SEND swap is settled by the resolver and never replayed.
    const tx = await transactionsStore.addTransaction({
        type: TransactionType.SEND,
        amount: 0,
        fee: 0,
        unit,
        data: JSON.stringify([{status: TransactionStatus.DRAFT, createdAt: new Date()}]),
        memo: translate('recovery_swapMemo'),
        mint: mintUrl,
        status: TransactionStatus.DRAFT,
    })

    const reservation = proofsStore.reserve(batch, {
        transactionId: tx.id,
        mintUrl,
        unit,
        operationType: 'swap-all',
        rollbackTo: 'UNSPENT',
    })

    let requestSent = false
    const onCountersReserved = (info: OperationCounters) => {
        requestSent = true
        Database.setReservationCounters(reservation.id, info)
    }

    const receive = async (increaseCounterBy?: number) =>
        (await walletStore.receive(mintUrl, unit, token, tx.id, {increaseCounterBy, onCountersReserved})) as any

    let result: any
    try {
        try {
            result = await receive()
        } catch (e: any) {
            if (!WalletUtils.shouldHealOutputsError(e)) throw e
            requestSent = false
            result = await receive(10)
        }
    } catch (e: any) {
        if (WalletUtils.isSwapOutcomeUnknown(e, requestSent)) {
            proofsStore.holdInterruptedReservation(reservation)
            await InterruptedOperationService.resolveInterruptedOperationsTask()
            return !proofsStore.isTransactionInterrupted(tx.id)
        }

        proofsStore.rollbackReservation(reservation)
        Database.removeInFlightRequest(tx.id)
        tx.update({
            status: TransactionStatus.ERROR,
            data: _audit(tx, {status: TransactionStatus.ERROR, error: WalletUtils.formatError(e)}),
        })
        throw e
    }

    const {proofs, swapFeePaid} = result
    const receivedAmount = CashuUtils.getProofsAmount(proofs)

    proofsStore.commitReservation(reservation, {
        toSpent: batch,
        newProofs: [{proofs, state: 'UNSPENT', tId: tx.id}],
        transactionUpdate: {
            id: tx.id,
            status: TransactionStatus.COMPLETED,
            data: _audit(tx, {status: TransactionStatus.COMPLETED, receivedAmount, swapFeePaid}),
            balanceAfter: (proofsStore.getUnitBalance(unit)?.unitBalance ?? 0) + receivedAmount,
            fee: swapFeePaid,
        },
    })
    return true
}

function _notSpent(secrets: string[]): Proof[] {
    return secrets
        .map(secret => proofsStore.getBySecret(secret))
        .filter((p): p is Proof => !!p && p.state !== 'SPENT')
}

function _audit(tx: Transaction, entry: Omit<TransactionData, 'createdAt'>): string {
    return JSON.stringify([...JSON.parse(tx.data), {...entry, createdAt: new Date()}])
}

const swapAllQueueAwaitable = (secrets?: string[]): Promise<SwapAllResult> =>
    createQueueAwaitable<SwapAllResult>({
        taskFunction: SWAP_ALL_TASK,
        task: () => swapAllTask(secrets),
    })

export const SwapAllOperationService = {swapAllTask, swapAllQueueAwaitable}
