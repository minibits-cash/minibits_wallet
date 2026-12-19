import {isAnnounced} from '../../../services/standingOrders/upcoming'
import type {StandingOrderView} from '../../../services/standingOrders/types'
import {getProblem, Problem} from '../../StandingOrders/standingOrderUi'

/** orderRef → the key of the problem the user acknowledged by opening its card. */
export type ProblemAcks = Record<string, string>

export type StandingOrderHighlight =
    | {kind: 'problem', order: StandingOrderView, problem: Problem}
    | {kind: 'upcoming', order: StandingOrderView}

const ms = (iso: string) => new Date(iso).getTime()

/**
 * One card per order: an unacknowledged problem (the same ones the detail screen shows),
 * otherwise its next run if due soon. Problems first, as they need the user; then upcoming
 * runs, soonest first.
 */
export const selectStandingOrderHighlights = (
    orders: StandingOrderView[],
    acks: ProblemAcks,
    now = Date.now(),
): StandingOrderHighlight[] => {
    const problems: StandingOrderHighlight[] = []
    const upcoming: StandingOrderView[] = []

    for (const order of orders) {
        const problem = getProblem(order, new Date(now))
        if (problem && acks[order.orderRef] !== problem.key) {
            problems.push({kind: 'problem', order, problem})
        } else if (isAnnounced(order, now)) {
            upcoming.push(order)
        }
    }

    upcoming.sort((a, b) => ms(a.nextRunAt!) - ms(b.nextRunAt!))
    return [...problems, ...upcoming.map(order => ({kind: 'upcoming' as const, order}))]
}

/**
 * Keeps only acknowledgements of problems that still exist. Once a problem is resolved its
 * acknowledgement is forgotten, so the same problem coming back later shows again.
 */
export const pruneAcks = (orders: StandingOrderView[], acks: ProblemAcks, now = Date.now()): ProblemAcks => {
    const kept: ProblemAcks = {}
    for (const order of orders) {
        const key = getProblem(order, new Date(now))?.key
        if (key && acks[order.orderRef] === key) kept[order.orderRef] = key
    }
    return kept
}
