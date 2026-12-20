import messaging from '@react-native-firebase/messaging'
import {rootStoreInstance} from '../../models'
import {generateId} from '../../utils/generateId'
import EventEmitter from '../../utils/eventEmitter'
import AppError, {Err} from '../../utils/AppError'
import {Database} from '../db'
import {KeyChain, NostrKeyPair} from '../keyChain'
import {MMKVStorage} from '../mmkvStorage'
import {log} from '../logService'
import {MinibitsClient} from '../minibitsService'
import {NotificationService} from '../notificationService'
import {lastDueAt, nextDueAfter} from './schedule'
import {StandingOrderRunner} from './standingOrderRunner'
import {decryptBackup, encryptBackup} from './standingOrderBackup'
import {
    MAX_STANDING_ORDERS,
    ServerStandingOrder,
    StandingOrder,
    StandingOrderDraft,
    StandingOrderRun,
    StandingOrderServerState,
    StandingOrderStatus as Status,
    StandingOrderView,
} from './types'

// Standing orders: SQLite holds the order, the server holds its schedule and pushes the
// wallet when a run is due. Changes go to the server first, so a failed call leaves both
// sides as they were and the user can simply try again.

/** When the server moved a new order's first run (its start passed while saving), start again this far ahead. */
const RESTART_DELAY_MS = 5 * 60 * 1000

const now = () => new Date().toISOString()

const toServerState = (s: ServerStandingOrder): StandingOrderServerState => ({
    isActive: s.isActive,
    isPaused: s.isPaused,
    isFinished: s.isFinished,
    nextRunAt: s.nextRunAt,
    lastError: s.lastError,
    failedPeriods: s.failedPeriods,
})

const findOrder = (orderRef: string): StandingOrder => {
    const order = Database.getStandingOrder(orderRef)
    if (!order) throw new AppError(Err.NOTFOUND_ERROR, 'Standing order not found', {orderRef})
    return order
}

const save = (order: StandingOrder) => Database.upsertStandingOrder({...order, updatedAt: now()})

const toView = (order: StandingOrder): StandingOrderView => {
    const isRunning = order.status === Status.ACTIVE && order.serverState?.isActive !== false
    return {
        ...order,
        nextRunAt: isRunning ? nextDueAfter(order, new Date())?.toISOString() ?? null : null,
        lastRun: Database.getStandingOrderRuns(order.orderRef, 1)[0] ?? null,
    }
}

const fromDraft = (draft: StandingOrderDraft) => ({
    payee: draft.payee.trim().toLowerCase(),
    amount: draft.amount,
    memo: draft.memo?.trim() || null,
    interval: draft.interval,
    startAt: draft.startAt,
    endAt: draft.endAt ?? null,
    runs: draft.runs ?? null,
})

const isBackupOn = () => rootStoreInstance.userSettingsStore.isStandingOrderBackupOn

const isSameTime = (a: string | null, b: string) => !!a && new Date(a).getTime() === new Date(b).getTime()

/** All orders, soonest next run first; orders that don't run go last. */
const list = (): StandingOrderView[] =>
    Database.getStandingOrders().map(toView).sort((a, b) => (a.nextRunAt ?? '~').localeCompare(b.nextRunAt ?? '~'))

const get = (orderRef: string): StandingOrderView | undefined => {
    const order = Database.getStandingOrder(orderRef)
    return order && toView(order)
}

/** Runs of one order, newest first. */
const getRuns = (orderRef: string): StandingOrderRun[] => Database.getStandingOrderRuns(orderRef)

const create = async (draft: StandingOrderDraft): Promise<StandingOrderView> => {
    if (Database.getStandingOrders().length >= MAX_STANDING_ORDERS) {
        throw new AppError(Err.VALIDATION_ERROR, 'Maximum number of standing orders reached', {max: MAX_STANDING_ORDERS})
    }

    const order: StandingOrder = {
        ...fromDraft(draft),
        orderRef: generateId(16),
        unit: 'sat',
        status: Status.ACTIVE,
        paidCount: 0,
        backupDirty: isBackupOn(),
        createdAt: now(),
        updatedAt: now(),
    }

    let server = await MinibitsClient.putStandingOrder(order.orderRef, order)

    // [Now] starts ~2 minutes ahead. If that passed while saving, the server moved the first
    // run to the next period: start a little later instead, so the first run still comes soon.
    if (!isSameTime(server.nextRunAt, order.startAt)) {
        order.startAt = new Date(Date.now() + RESTART_DELAY_MS).toISOString()
        server = await MinibitsClient.putStandingOrder(order.orderRef, order)

        if (!isSameTime(server.nextRunAt, order.startAt)) {
            // ponytail: only a badly wrong device clock gets here; the server's schedule wins
            log.warn('[StandingOrderService.create] Server moved the first run', {startAt: order.startAt, nextRunAt: server.nextRunAt})
        }
    }

    save({...order, serverState: toServerState(server)})
    log.info('[StandingOrderService.create] Created standing order', {orderRef: order.orderRef, interval: order.interval})
    void uploadBackups()
    return toView(findOrder(order.orderRef))
}

/** Edit amount, schedule or memo. Keeps the orderRef. */
const update = async (orderRef: string, draft: StandingOrderDraft): Promise<StandingOrderView> => {
    const order = findOrder(orderRef)
    // A new payee is a new order.
    if (draft.payee.trim().toLowerCase() !== order.payee) {
        throw new AppError(Err.VALIDATION_ERROR, 'Payee of a standing order cannot be changed', {orderRef})
    }

    const edited = {...order, ...fromDraft(draft), backupDirty: isBackupOn()}
    const server = await MinibitsClient.putStandingOrder(orderRef, edited)
    const last = lastDueAt(edited)
    const isFinished = server.isFinished || (!!last && last.getTime() < Date.now())

    save({...edited, serverState: toServerState(server), status: isFinished ? Status.FINISHED : order.status})
    // a new schedule must not pay its past due times through catch-up
    if (edited.interval !== order.interval || edited.startAt !== order.startAt) StandingOrderRunner.skipDuePeriods(edited)
    void uploadBackups()
    return toView(findOrder(orderRef))
}

/** Pushes for a paused order are ignored, so it is marked paused locally first. */
const pause = async (orderRef: string) => {
    save({...findOrder(orderRef), status: Status.PAUSED})
    const server = await MinibitsClient.putStandingOrderPaused(orderRef, true)
    save({...findOrder(orderRef), serverState: toServerState(server)})
}

/** The server schedules the next run after now: runs due while paused are never paid. */
const resume = async (orderRef: string) => {
    const order = findOrder(orderRef)
    // an order the server stopped needs its schedule saved again to get pushes
    if (order.serverState?.isActive === false) await MinibitsClient.putStandingOrder(orderRef, order)
    const server = await MinibitsClient.putStandingOrderPaused(orderRef, false)
    save({...findOrder(orderRef), status: Status.ACTIVE, serverState: toServerState(server)})
    StandingOrderRunner.skipDuePeriods(findOrder(orderRef))
}

/** Server first: an order still on the server keeps sending pushes. Deleting twice is safe. */
const remove = async (orderRef: string) => {
    await MinibitsClient.deleteStandingOrder(orderRef)
    Database.deleteStandingOrder(orderRef)
}

/** Save the schedule again after the server stopped the order for failed deliveries. */
const reactivate = async (orderRef: string) => {
    const order = findOrder(orderRef)
    const server = await MinibitsClient.putStandingOrder(orderRef, order)
    save({...order, serverState: toServerState(server)})
}

/** Run the latest failed period again, while it is inside the payment window. */
const retry = (orderRef: string) =>
    new Promise<void>(resolve =>
        // the payment queue, so a retry never selects proofs alongside a pushed run or NWC
        NotificationService.addNwcQueueTask(`_standingOrderRetry-${orderRef}-${Date.now()}`, async () => {
            try {
                await StandingOrderRunner.retry(orderRef)
            } finally {
                resolve()
            }
        }),
    )

/**
 * Bring the server in line with the local orders: re-save orders the server lost and keep
 * the server's view of each, which drives the Error label. Orders the server has and this
 * install does not are left alone; restoring them is recovery's job (B5).
 */
const sync = async () => {
    // nothing local to bring in line; server-only orders are recovery's job
    if (Database.getStandingOrders().length === 0) return

    let serverOrders: ServerStandingOrder[]
    try {
        serverOrders = await MinibitsClient.getStandingOrders()
    } catch (e: any) {
        if (e.params?.status === 404) {
            // our profile is gone: it moved to another device, which now runs these orders
            for (const order of Database.getStandingOrders()) {
                if (order.status !== Status.FINISHED) save({...order, status: Status.STOPPED})
            }
        }
        log.warn('[StandingOrderService.sync] Could not get standing orders', {message: e.message, status: e.params?.status})
        return
    }

    const byRef = new Map(serverOrders.map(s => [s.orderRef, s]))

    for (const order of Database.getStandingOrders()) {
        if (order.status === Status.STOPPED) continue
        try {
            let server = byRef.get(order.orderRef)

            if (!server) {
                if (order.status === Status.FINISHED) continue
                server = await MinibitsClient.putStandingOrder(order.orderRef, order)
                if (order.status === Status.PAUSED) server = await MinibitsClient.putStandingOrderPaused(order.orderRef, true)
                log.info('[StandingOrderService.sync] Saved an order the server did not have', {orderRef: order.orderRef})
            } else if (order.status === Status.PAUSED && !server.isPaused) {
                // pause is saved locally first; its server call failed
                server = await MinibitsClient.putStandingOrderPaused(order.orderRef, true)
            }

            save({
                ...order,
                serverState: toServerState(server),
                status: server.isFinished ? Status.FINISHED : order.status,
            })
        } catch (e: any) {
            log.warn('[StandingOrderService.sync] Could not sync order', {orderRef: order.orderRef, message: e.message})
        }
    }

    EventEmitter.emit('ev_standingOrdersSynced', undefined)
}

/**
 * Whether the server pushes to this phone. After a profile recovery the previous phone
 * still holds the orders; only the phone the server pushes to may catch up, or both could
 * pay the same period. Any doubt counts as no: that costs a missed run, never a double one.
 */
const isRegisteredDevice = async (): Promise<boolean> => {
    try {
        const [registered, own] = await Promise.all([
            MinibitsClient.getRegisteredDeviceToken(),
            messaging().getToken(),
        ])
        return !!own && registered === own
    } catch (e: any) {
        log.warn('[StandingOrderService.isRegisteredDevice] Could not check', {message: e.message})
        return false
    }
}

/**
 * App start and return to foreground: sync with the server, settle runs a crash or a
 * background wake left open, then pay any due period whose push never came.
 */
const onAppOpen = async () => {
    await sync()
    await uploadBackups()
    // on the payment queue pushes use, so catch-up never pays alongside a pushed run or NWC
    NotificationService.addNwcQueueTask(`_standingOrderCatchUp-${Date.now()}`, async () => {
        try {
            StandingOrderRunner.resolveUnfinishedRuns()
            await StandingOrderRunner.catchUp(isRegisteredDevice)
        } catch (e: any) {
            log.error('[StandingOrderService.onAppOpen]', {message: e.message})
        }
    })
}

// How many orders the last recovery restored (paused), for the list's warning row. 0 = dismissed.
const RESTORED_COUNT_KEY = 'standingOrdersRestoredCount'

const getRestoredCount = (): number => MMKVStorage.load(RESTORED_COUNT_KEY) ?? 0

const dismissRestored = () => MMKVStorage.save(RESTORED_COUNT_KEY, 0)

// ── Backup ──────────────────────────────────────────────────────────────────
// An order's backupDirty means the server's backup is not what it should be: the order
// changed, was paid, or the seed or the Privacy switch changed. Uploads that fail leave it
// set, and the next app open tries again.

let cachedSeedKey: {mnemonic: string, key: NostrKeyPair} | undefined

/** The wallet seed's NIP-06 key, which backups are encrypted to (not the profile key, which can move). */
const getSeedKey = async (): Promise<NostrKeyPair> => {
    const mnemonic = (await rootStoreInstance.walletStore.getCachedWalletKeys()).SEED?.mnemonic
    if (!mnemonic) throw new AppError(Err.KEYCHAIN_ERROR, 'Wallet seed not available for the standing order backup')
    if (cachedSeedKey && cachedSeedKey.mnemonic === mnemonic) return cachedSeedKey.key
    const key = KeyChain.deriveNostrKeyPair(mnemonic)
    cachedSeedKey = {mnemonic, key}
    return key
}

let uploading: Promise<void> = Promise.resolve()

/**
 * Upload, or with backups off remove, the backup of every order whose backup is behind.
 * One run at a time, so a slower earlier run never overwrites what a later one decided
 * (e.g. an upload still running when the user turns backups off).
 */
const uploadBackups = (): Promise<void> => (uploading = uploading.then(uploadDirtyBackups))

const uploadDirtyBackups = async () => {
    const dirty = Database.getStandingOrders().filter(o => o.backupDirty && o.status !== Status.STOPPED)
    if (dirty.length === 0) return

    let seedKey: NostrKeyPair | undefined
    try {
        seedKey = isBackupOn() ? await getSeedKey() : undefined
    } catch (e: any) {
        log.warn('[StandingOrderService.uploadBackups] No seed key', {message: e.message})
        return
    }
    for (const order of dirty) {
        try {
            await MinibitsClient.putStandingOrderBackup(order.orderRef, seedKey ? encryptBackup(order, seedKey) : null)
            // done only if nothing changed meanwhile; else the next queued run uploads again
            const latest = Database.getStandingOrder(order.orderRef)
            const isCurrent = latest?.updatedAt === order.updatedAt && latest.paidCount === order.paidCount && isBackupOn() === !!seedKey
            if (isCurrent) Database.setStandingOrderBackupDirty(order.orderRef, false)
        } catch (e: any) {
            log.warn('[StandingOrderService.uploadBackups] Backup not saved', {orderRef: order.orderRef, message: e.message})
        }
    }
}

/** The Privacy screen switch: uploads every backup, or removes them all. */
const setBackupEnabled = async (isOn: boolean) => {
    rootStoreInstance.userSettingsStore.setIsStandingOrderBackupOn(isOn)
    for (const order of Database.getStandingOrders()) Database.setStandingOrderBackupDirty(order.orderRef, true)
    await uploadBackups()
}

/**
 * After a recovery moved a profile here (/profile/recover or /profile/recoverAddress), with
 * this install logged in under the profile's key. recoveredMnemonic is the seed the user
 * entered: backups of the orders that came with the profile are encrypted to it.
 *
 * - an order this install has: kept as is; its backup is uploaded again, to the current seed
 * - a backup that opens: restored as a paused order, for the user to review and resume
 * - no backup, or one that does not open: deleted on the server, since without payee and
 *   amount nobody can pay it and the server would keep pushing for it
 *
 * Never throws: a failure must not fail the recovery. What it did not get to stays on the
 * server, ignored by sync.
 */
const afterProfileMoved = async (recoveredMnemonic: string) => {
    try {
        const recoveredKey = KeyChain.deriveNostrKeyPair(recoveredMnemonic)
        const serverOrders = await MinibitsClient.getStandingOrders()
        let restored = 0

        for (const s of serverOrders) {
            if (Database.getStandingOrder(s.orderRef)) continue
            try {
                const data = s.encryptedOrder ? decryptBackup(s.encryptedOrder, s.orderRef, recoveredKey) : undefined
                if (!data) {
                    await MinibitsClient.deleteStandingOrder(s.orderRef)
                    log.info('[StandingOrderService.afterProfileMoved] Deleted an order without a readable backup', {orderRef: s.orderRef})
                    continue
                }

                const server = s.isFinished || s.isPaused ? s : await MinibitsClient.putStandingOrderPaused(s.orderRef, true)
                Database.upsertStandingOrder({
                    ...data,
                    status: s.isFinished ? Status.FINISHED : Status.PAUSED,
                    serverState: toServerState(server),
                    createdAt: data.updatedAt,
                    updatedAt: now(),
                })
                if (!s.isFinished) restored++
            } catch (e: any) {
                log.warn('[StandingOrderService.afterProfileMoved] Order not restored', {orderRef: s.orderRef, message: e.message})
            }
        }

        // every backup, restored or local, goes up again encrypted to the seed the wallet now has
        for (const order of Database.getStandingOrders()) Database.setStandingOrderBackupDirty(order.orderRef, true)

        if (restored > 0) MMKVStorage.save(RESTORED_COUNT_KEY, getRestoredCount() + restored)
        log.info('[StandingOrderService.afterProfileMoved] Done', {serverOrders: serverOrders.length, restored})

        await uploadBackups()
    } catch (e: any) {
        log.error('[StandingOrderService.afterProfileMoved]', {message: e.message})
    }
}

/**
 * Whether this device can run standing orders. UNAVAILABLE: no push transport at all (e.g. Android
 * without Google Play services), so no order can run. NOTIFICATIONS_OFF: orders run, but the user
 * does not see their results.
 */
export enum PushStatus {
    AVAILABLE = 'AVAILABLE',
    NOTIFICATIONS_OFF = 'NOTIFICATIONS_OFF',
    UNAVAILABLE = 'UNAVAILABLE',
}

/** The server pushes to the token on the wallet profile; without one no order can run. */
const getPushStatus = async (): Promise<PushStatus> => {
    // Debug builds only: an iOS simulator gets no push token, yet orders can be set up and
    // synced there. Pushes still won't arrive, so nothing gets paid.
    if (!rootStoreInstance.walletProfileStore.device && !__DEV__) return PushStatus.UNAVAILABLE
    return (await NotificationService.areNotificationsEnabled()) ? PushStatus.AVAILABLE : PushStatus.NOTIFICATIONS_OFF
}

export const StandingOrderService = {
    setBackupEnabled,
    getPushStatus,
    list,
    get,
    getRuns,
    create,
    update,
    pause,
    resume,
    remove,
    reactivate,
    retry,
    sync,
    onAppOpen,
    afterProfileMoved,
    getRestoredCount,
    dismissRestored,
}
