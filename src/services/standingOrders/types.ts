// Standing order types. Shared by the service, the screens and (Stage B) the SQLite repo.
// Times are ISO 8601 UTC strings, as the server sends them.

export type StandingOrderInterval = 'hour' | 'day' | 'week' | 'month'

export enum StandingOrderStatus {
    ACTIVE = 'ACTIVE',
    PAUSED = 'PAUSED',
    STOPPED = 'STOPPED', // our profile is gone (moved to another device)
    FINISHED = 'FINISHED',
}

// Mirrors the transaction lifecycle. EXECUTING spans the whole transfer transaction.
export enum StandingOrderRunStatus {
    DRAFT = 'DRAFT',         // period claimed, no network call yet
    PREPARED = 'PREPARED',   // invoice saved and checked, transferTask not called
    EXECUTING = 'EXECUTING', // set before transferTask; the transfer tx lives here
    COMPLETED = 'COMPLETED',
    ERROR = 'ERROR',         // attempted and failed; retryable inside the payment window
    MISSED = 'MISSED',       // never attempted
}

export type StandingOrderSchedule = {
    interval: StandingOrderInterval
    startAt: string
    endAt?: string | null
    runs?: number | null
}

// The server's view of the order, cached for display only.
export type StandingOrderServerState = {
    isActive: boolean
    isPaused: boolean
    isFinished: boolean
    nextRunAt: string | null
    lastError: string | null
    failedPeriods: number
}

export type StandingOrder = StandingOrderSchedule & {
    orderRef: string
    payee: string // lightning address
    amount: number
    unit: 'sat'
    memo?: string | null
    status: StandingOrderStatus
    serverState?: StandingOrderServerState | null
    paidCount: number // stored and backed up: run history is not, so a restored order keeps its progress
    backupDirty?: boolean // the server's encrypted backup is behind the local order
    createdAt: string
    updatedAt: string
}

export type StandingOrderRun = {
    orderRef: string
    dueAt: string
    status: StandingOrderRunStatus
    paymentRequest?: string | null
    transactionId?: number | null
    error?: string | null
    updatedAt: string
}

// What the create / edit flow produces.
export type StandingOrderDraft = StandingOrderSchedule & {
    payee: string
    amount: number
    memo?: string | null
}

// An order with what the list and detail screens derive from its runs and schedule.
export type StandingOrderView = StandingOrder & {
    nextRunAt: string | null
    lastRun: StandingOrderRun | null
}

// The order as the server returns it: the schedule, its delivery state and the opaque backup.
export type ServerStandingOrder = {
    orderRef: string
    interval: StandingOrderInterval
    startAt: string
    endAt: string | null
    nextRunAt: string | null
    lastAttemptAt: string | null
    lastError: string | null
    failedPeriods: number
    isActive: boolean
    isPaused: boolean
    isFinished: boolean
    encryptedOrder: string | null
}

export const MAX_STANDING_ORDERS = 20
export const MAX_STANDING_ORDER_RUNS = 10_000
export const MAX_STANDING_ORDER_MEMO_LENGTH = 100
