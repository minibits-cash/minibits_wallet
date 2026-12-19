import {useCallback, useEffect, useRef, useState} from 'react'
import {AppState} from 'react-native'
import {useFocusEffect, useNavigation} from '@react-navigation/native'
import type {TxKeyPath} from '../../../i18n'
import {log} from '../../../services/logService'
import {MMKVStorage} from '../../../services/mmkvStorage'
import {StandingOrderRunner} from '../../../services/standingOrders/standingOrderRunner'
import {StandingOrderService} from '../../../services/standingOrders/standingOrderService'
import {nextUpcomingChangeAt} from '../../../services/standingOrders/upcoming'
import type {StandingOrderView} from '../../../services/standingOrders/types'
import {useThemeColor} from '../../../theme'
import EventEmitter from '../../../utils/eventEmitter'
import type {Problem} from '../../StandingOrders/standingOrderUi'
import {ProblemAcks, pruneAcks, selectStandingOrderHighlights} from './standingOrderHighlights'
import type {HighlightItem} from './types'

// setTimeout overflows past ~24.8 days; a shorter cap also re-checks after a clock change.
const MAX_TIMER_MS = 6 * 60 * 60 * 1000
// fire just after the boundary, so the run is already inside (or past) it
const TIMER_SLACK_MS = 1000

const ACKS_KEY = 'standingOrderProblemAcks'

const PROBLEM_LABEL_TX: Record<Problem['kind'], TxKeyPath> = {
    runFailed: 'walletScreen_paymentFailed',
    serverStopped: 'walletScreen_orderStopped',
    movedDevice: 'walletScreen_orderStopped',
    delivery: 'walletScreen_deliveryProblem',
}

const listOrders = (): StandingOrderView[] | undefined => {
    try {
        return StandingOrderService.list()
    } catch (e: any) {
        log.warn('[useStandingOrderHighlights] Could not list standing orders', {message: e.message})
        return undefined
    }
}

const loadAcks = (): ProblemAcks => {
    try {
        return MMKVStorage.load(ACKS_KEY) ?? {}
    } catch (e: any) {
        log.warn('[useStandingOrderHighlights] Could not load acknowledged problems', {message: e.message})
        return {}
    }
}

const saveAcks = (acks: ProblemAcks) => {
    try {
        MMKVStorage.save(ACKS_KEY, acks)
    } catch (e: any) {
        log.warn('[useStandingOrderHighlights] Could not save acknowledged problems', {message: e.message})
    }
}

/**
 * All standing orders, undefined until they could be read. Orders live in SQLite, not in a
 * store, so this reloads them on focus, on return to the foreground, after a run or a sync,
 * and at the moment an upcoming run enters its lead or falls due.
 */
const useStandingOrders = (): StandingOrderView[] | undefined => {
    // read at mount, so the first frame already has the cards and the band does not jump
    const [orders, setOrders] = useState<StandingOrderView[] | undefined>(listOrders)
    const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

    const reload = useCallback(function reload() {
        clearTimeout(timerRef.current)
        const next = listOrders()
        if (!next) return
        setOrders(next)

        const now = Date.now()
        const changeAt = nextUpcomingChangeAt(next, now)
        if (changeAt !== null) {
            timerRef.current = setTimeout(reload, Math.min(changeAt - now + TIMER_SLACK_MS, MAX_TIMER_MS))
        }
    }, [])

    // edits, pauses, retries and deletes happen on other screens
    useFocusEffect(reload)

    useEffect(() => {
        const onChange = () => reload()
        EventEmitter.on('ev_standingOrderRun', onChange)
        EventEmitter.on('ev_standingOrdersSynced', onChange)
        // timers don't run in the background
        const appStateSub = AppState.addEventListener('change', state => {
            if (state === 'active') reload()
        })
        return () => {
            EventEmitter.off('ev_standingOrderRun', onChange)
            EventEmitter.off('ev_standingOrdersSynced', onChange)
            appStateSub.remove()
            clearTimeout(timerRef.current)
        }
    }, [])

    return orders
}

/**
 * Standing order cards, one per order:
 * - a problem (failed run, order stopped, delivery failing) until it is resolved or the user
 *   opens its card, which acknowledges it; the same problem happening again shows again
 * - otherwise its next run when due soon (see ANNOUNCE_LEAD_MS); the amount turns to the
 *   warn color when no mint can cover it with its fee reserve
 * Call from an observer: canPay reads the proofs store.
 */
export const useStandingOrderHighlights = (): HighlightItem[] => {
    const orders = useStandingOrders()
    const [acks, setAcks] = useState<ProblemAcks>(loadAcks)
    const navigation = useNavigation()
    const warn = useThemeColor('warn') as string
    const error = useThemeColor('error') as string
    const textDim = useThemeColor('textDim') as string

    // forget acknowledgements of resolved problems, so the same problem coming back shows again
    useEffect(() => {
        if (!orders) return
        const kept = pruneAcks(orders, acks)
        if (Object.keys(kept).length !== Object.keys(acks).length) {
            setAcks(kept)
            saveAcks(kept)
        }
    }, [orders])

    const gotoOrder = (orderRef: string) => {
        // @ts-ignore
        navigation.navigate('StandingOrderDetail', {orderRef})
    }

    const openProblem = (orderRef: string, problemKey: string) => {
        const next = {...acks, [orderRef]: problemKey}
        setAcks(next)
        saveAcks(next)
        gotoOrder(orderRef)
    }

    return selectStandingOrderHighlights(orders ?? [], acks).map(h => {
        const {order} = h
        const name = order.memo || order.payee

        if (h.kind === 'problem') {
            return {
                key: `standingOrderProblem-${order.orderRef}`,
                name,
                label: {kind: 'text', tx: PROBLEM_LABEL_TX[h.problem.kind]},
                labelColor: error,
                labelIcon: 'faTriangleExclamation',
                amount: order.amount,
                // not going out: dimmed, like a paused order's amount
                amountColor: textDim,
                onPress: () => openProblem(order.orderRef, h.problem.key),
            }
        }
        return {
            key: `standingOrder-${order.orderRef}`,
            name,
            label: {kind: 'dueIn', dueAt: order.nextRunAt!},
            amount: order.amount,
            amountColor: StandingOrderRunner.canPay(order.amount) ? undefined : warn,
            onPress: () => gotoOrder(order.orderRef),
        }
    })
}
