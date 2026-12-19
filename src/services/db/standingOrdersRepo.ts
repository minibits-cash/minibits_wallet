import {getInstance} from './instance'
import {dbError} from './errors'
import {
  StandingOrder,
  StandingOrderRun,
  StandingOrderRunStatus as Run,
} from '../standingOrders/types'

// ─────────────────────────────────────────────────────────────────────────────
// Standing orders and their per-period runs (see STANDING_ORDERS_COLUMNS and
// STANDING_ORDER_RUNS_COLUMNS in schema.ts).
// ─────────────────────────────────────────────────────────────────────────────

/** Runs a crash can leave behind: they started and never reached a final state. */
const UNFINISHED_RUN_STATUSES = [Run.DRAFT, Run.PREPARED, Run.EXECUTING]

const toOrder = (row: any): StandingOrder => ({
  ...row,
  serverState: row.serverState ? JSON.parse(row.serverState) : null,
  backupDirty: row.backupDirty === 1,
})

/** Insert or replace the whole order. */
export const upsertStandingOrder = function (order: StandingOrder): void {
  try {
    getInstance().execute(
      `INSERT OR REPLACE INTO standing_orders
        (orderRef, payee, amount, unit, memo, interval, startAt, endAt, runs, status, paidCount, serverState, backupDirty, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        order.orderRef,
        order.payee,
        order.amount,
        order.unit,
        order.memo ?? null,
        order.interval,
        order.startAt,
        order.endAt ?? null,
        order.runs ?? null,
        order.status,
        order.paidCount,
        order.serverState ? JSON.stringify(order.serverState) : null,
        order.backupDirty ? 1 : 0,
        order.createdAt,
        order.updatedAt,
      ],
    )
  } catch (e: any) {
    throw dbError('Standing order could not be saved to the database', e)
  }
}

export const getStandingOrders = function (): StandingOrder[] {
  try {
    const {rows} = getInstance().execute(`SELECT * FROM standing_orders ORDER BY createdAt`)
    return (rows?._array ?? []).map(toOrder)
  } catch (e: any) {
    throw dbError('Standing orders could not be retrieved from the database', e)
  }
}

export const getStandingOrder = function (orderRef: string): StandingOrder | undefined {
  try {
    const {rows} = getInstance().execute(`SELECT * FROM standing_orders WHERE orderRef = ?`, [orderRef])
    const row = rows?.item(0)
    return row ? toOrder(row) : undefined
  } catch (e: any) {
    throw dbError('Standing order could not be retrieved from the database', e)
  }
}

/** The order and its runs, together. */
export const deleteStandingOrder = function (orderRef: string): void {
  try {
    getInstance().executeBatch([
      [`DELETE FROM standing_order_runs WHERE orderRef = ?`, [orderRef]],
      [`DELETE FROM standing_orders WHERE orderRef = ?`, [orderRef]],
    ])
  } catch (e: any) {
    throw dbError('Standing order could not be deleted from the database', e)
  }
}

/**
 * The once-per-period claim. Inserts the run for (orderRef, dueAt) and returns true,
 * or returns false when the period already has a run: then someone else is paying it,
 * paid it, or recorded it as missed, and the caller must not pay.
 */
/** Mark whether the server's backup of an order is behind the local order. */
export const setStandingOrderBackupDirty = function (orderRef: string, isDirty: boolean): void {
  try {
    getInstance().execute(
      `UPDATE standing_orders SET backupDirty = ? WHERE orderRef = ?`,
      [isDirty ? 1 : 0, orderRef],
    )
  } catch (e: any) {
    throw dbError('Standing order backup state could not be saved', e)
  }
}

export const claimStandingOrderRun = function (
  orderRef: string,
  dueAt: string,
  status: Run.DRAFT | Run.MISSED = Run.DRAFT,
): boolean {
  try {
    const {rowsAffected} = getInstance().execute(
      `INSERT OR IGNORE INTO standing_order_runs (orderRef, dueAt, status, updatedAt) VALUES (?, ?, ?, ?)`,
      [orderRef, dueAt, status, new Date().toISOString()],
    )
    return rowsAffected > 0
  } catch (e: any) {
    throw dbError('Standing order run could not be saved to the database', e)
  }
}

/**
 * Claim a failed period again for a retry: ERROR goes back to DRAFT. Returns false when
 * the run is no longer ERROR (a retry is already under way, or it got paid).
 */
export const reclaimFailedStandingOrderRun = function (orderRef: string, dueAt: string): boolean {
  try {
    const {rowsAffected} = getInstance().execute(
      `UPDATE standing_order_runs SET status = ?, error = NULL, updatedAt = ?
       WHERE orderRef = ? AND dueAt = ? AND status = ?`,
      [Run.DRAFT, new Date().toISOString(), orderRef, dueAt, Run.ERROR],
    )
    return rowsAffected > 0
  } catch (e: any) {
    throw dbError('Standing order run could not be updated in the database', e)
  }
}

/**
 * Move a run on. Fields not given keep their value. Reaching COMPLETED also counts the
 * payment on the order, in the same transaction and only once per run.
 */
export const updateStandingOrderRun = function (
  orderRef: string,
  dueAt: string,
  fields: {status: Run; paymentRequest?: string; transactionId?: number; error?: string | null},
): void {
  const now = new Date().toISOString()
  try {
    getInstance().executeBatch([
      // before the run update below, so the NOT EXISTS still sees the previous status
      ...(fields.status === Run.COMPLETED
        ? [[
            `UPDATE standing_orders SET paidCount = paidCount + 1, updatedAt = ?
             WHERE orderRef = ? AND NOT EXISTS (
               SELECT 1 FROM standing_order_runs WHERE orderRef = ? AND dueAt = ? AND status = ?)`,
            [now, orderRef, orderRef, dueAt, Run.COMPLETED],
          ] as [string, any[]]]
        : []),
      [
        `UPDATE standing_order_runs
         SET status = ?, paymentRequest = COALESCE(?, paymentRequest), transactionId = COALESCE(?, transactionId),
             error = ?, updatedAt = ?
         WHERE orderRef = ? AND dueAt = ?`,
        [
          fields.status,
          fields.paymentRequest ?? null,
          fields.transactionId ?? null,
          fields.error ?? null,
          now,
          orderRef,
          dueAt,
        ],
      ],
    ])
  } catch (e: any) {
    throw dbError('Standing order run could not be updated in the database', e)
  }
}

/** Runs of one order, newest first. */
export const getStandingOrderRuns = function (orderRef: string, limit: number = 100): StandingOrderRun[] {
  try {
    const {rows} = getInstance().execute(
      `SELECT * FROM standing_order_runs WHERE orderRef = ? ORDER BY dueAt DESC LIMIT ?`,
      [orderRef, limit],
    )
    return (rows?._array ?? []) as StandingOrderRun[]
  } catch (e: any) {
    throw dbError('Standing order runs could not be retrieved from the database', e)
  }
}

/** Runs a crash left in DRAFT, PREPARED or EXECUTING, across all orders (startup recovery). */
export const getUnfinishedStandingOrderRuns = function (): StandingOrderRun[] {
  try {
    const {rows} = getInstance().execute(
      `SELECT * FROM standing_order_runs WHERE status IN (${UNFINISHED_RUN_STATUSES.map(() => '?').join(', ')})`,
      UNFINISHED_RUN_STATUSES,
    )
    return (rows?._array ?? []) as StandingOrderRun[]
  } catch (e: any) {
    throw dbError('Standing order runs could not be retrieved from the database', e)
  }
}
