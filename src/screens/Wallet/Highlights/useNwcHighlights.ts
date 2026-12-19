import {useStores} from '../../../models'
import type {HighlightItem} from './types'

/** What each NWC connection spent today, if anything. Call from an observer. */
export const useNwcHighlights = (): HighlightItem[] => {
    const {nwcStore} = useStores()

    return nwcStore.all
        .filter(c => c.remainingDailyLimit !== c.dailyLimit)
        .map(c => ({
            key: `nwc-${c.connectionPubkey}`,
            name: c.name,
            label: {kind: 'text', tx: 'walletScreen_spentToday'},
            amount: c.dailyLimit - c.remainingDailyLimit,
        }))
}
