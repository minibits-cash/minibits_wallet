import notifee, { AndroidForegroundServiceType, AndroidImportance, AuthorizationStatus, DisplayedNotification } from '@notifee/react-native'
import { colors } from '../theme'
import { log } from './logService'
import {
    MINIBIT_SERVER_NOSTR_PUBKEY,    
} from '@env'
import messaging, { FirebaseMessagingTypes } from '@react-native-firebase/messaging'
import { MintUnit, formatCurrency, getCurrency } from './wallet/currency'
import { NostrClient, NostrEvent, NostrProfile } from './nostrService'
import AppError, { Err } from '../utils/AppError'
import { Platform } from 'react-native'
import { rootStoreInstance, setupRootStore } from '../models'
import { LISTEN_FOR_NWC_EVENTS, NwcRequest, nwcPngUrl } from '../models/NwcStore';
import { HANDLE_NWC_REQUEST_TASK, WalletTask, WalletTaskResult } from './walletService'
import { SyncQueue } from './syncQueueService'
import EventEmitter from '../utils/eventEmitter'
import { delay } from '../utils/delay'
import TaskQueue, { Task, TaskId, TaskStatus } from 'taskon'
import { minibitsPngIcon } from '../components/MinibitsIcon'

export type NotifyReceiveToLnurlData = {
    type: 'NotifyReceiveToLnurlData',
    data: {
        amount: number,
        unit: 'sat',
        comment?: string | null,
        zapSenderProfile?: NostrProfile
    }    
}

export type NotifyNwcRequestData = {
  type: 'NotifyNwcRequestData',
  data: {
    requestEvent: NostrEvent,
  }
}

export type NotifyStandingOrderData = {
  type: 'NotifyStandingOrderData',
  data: {
    orderRef: string,
    dueAt: string,
  }
}

let _nwcQueue: any = undefined

// Tracks the active NWC foreground-service teardown loop so it can never run
// twice and a stray poll can always be cleared. The poll is the ONLY automatic
// closer of the shared foreground service, so its teardown must be idempotent
// and exception-safe — a missed stop leaves the service to hit Android's
// shortService timeout → ANR.
let _nwcListenerPoll: ReturnType<typeof setInterval> | undefined = undefined
let _nwcListenerClosing = false
let _nwcListenerNotificationId: string | undefined = undefined

// Tear down the NWC listener / shared foreground service. Shared by the adaptive
// poll AND the notification "Stop" action (index.js), so the Stop press releases
// any in-flight pay_invoice immediately instead of waiting for the next poll tick.
// Idempotent for the duration of a single teardown (guards a poll/Stop race), then
// resets so a later task foreground service can still be stopped by its own Stop.
const closeNwcListener = async function (): Promise<void> {
    if (_nwcListenerClosing) return
    _nwcListenerClosing = true

    // The Stop action also ends other tasks' foreground services. Only a listener started here
    // owns the subscription: without push messages the app keeps its own one open.
    const isListenerRunning = !!_nwcListenerPoll

    if (_nwcListenerPoll) {
        clearInterval(_nwcListenerPoll)
        _nwcListenerPoll = undefined
    }

    // Tell any in-flight NWC pay_invoice that the background context is going away,
    // so it can stop waiting for its async melt result (no separate timeout needed —
    // the wait is bound to this listener's lifetime).
    EventEmitter.emit('ev_nwcListenerClosing', undefined)

    try {
        // before the service stops: Android may freeze the app right after
        if(isListenerRunning) {
            log.trace('[closeNwcListener] Closing nwcSubscription')
            rootStoreInstance.nwcStore.resetSubscription()
        }

        if(Platform.OS === 'android') {
            log.trace('[closeNwcListener] Terminating Android foreground service')
            await stopForegroundService()
        } else {
            if(_nwcListenerNotificationId) {
                await cancelNotification(_nwcListenerNotificationId)
            }
        }
    } catch (e: any) {
        log.warn('[closeNwcListener] Failed to close NWC listener', {message: e.message})
    } finally {
        _nwcListenerNotificationId = undefined
        _nwcListenerClosing = false
    }
}

const getNwcQueue = function () {
    if(!_nwcQueue) {
        _nwcQueue = new TaskQueue({
            concurrency: 1, // strictly synchronous processing
            returnError: true,
            stopOnError: false,            
            taskPrioritizationMode: "head",            
          })
        return _nwcQueue as TaskQueue
    }

    return _nwcQueue as TaskQueue
}


/** Resolves when the task is done. A background push handler must await it (see onBackgroundNotification). */
const addNwcQueueTask = function (taskId: TaskId, task: Promise<any> | any): Promise<void> {
    const queue = getNwcQueue()

    log.info(`Adding new nwcQueue task ${taskId} to the queue`)

    return queue
    .addTask(
        task,
        taskId, _handleNwcQueueTaskStatusChange)
    .then((result: any) => {
        log.info(`nwcQueue task ${taskId} completed.`)
    })
}

const _handleNwcQueueTaskStatusChange = (status: TaskStatus) => {
    log.trace(
        `[_handleNwcQueueTaskStatusChange] The status of task changed to ${status}`,
    )
}


const DEFAULT_CHANNEL_ID = 'default'
const DEFAULT_CHANNEL_NAME = 'Minibits notifications'

const NWC_CHANNEL_ID = 'nwcDefault';
const NWC_CHANNEL_NAME = 'Connected services'
export const NWC_LISTENER_NAME = 'Connected services'

export const TASK_QUEUE_CHANNEL_ID = 'internalDefault'
export const TASK_QUEUE_CHANNEL_NAME = 'Minibits tasks'

export const TEST_CHANNEL_ID = 'testDefault'
export const TEST_CHANNEL_NAME = 'Minibits test tasks'

// The device token is registered whatever the notification permission: data pushes (NWC
// requests, standing orders) reach the app without it. The permission only governs showing
// visible notifications.
/**
 * Get the FCM token and register it on the wallet profile if it changed. Never throws:
 * returns null when there is no token, e.g. on an iOS simulator without an APNS token
 * (FCM refuses to issue one then) or on Android without Google Play services.
 */
const refreshDeviceToken = async (): Promise<string | null> => {
    try {
        await messaging().registerDeviceForRemoteMessages()

        if (Platform.OS === 'ios') {
            let apnsToken = await messaging().getAPNSToken()
            let retries = 0
            while (!apnsToken && retries < 5) {
                await delay(1000)
                apnsToken = await messaging().getAPNSToken()
                retries++
            }
            log.trace(`[refreshDeviceToken] APNS token: ${apnsToken}`)
            if (!apnsToken) {
                log.warn('[refreshDeviceToken] No APNS token available (simulator?), skipping FCM token fetch.')
                return null
            }
        }

        const deviceToken = await messaging().getToken()
        log.trace(`[refreshDeviceToken] Device token: ${deviceToken}`)

        const {walletProfileStore} = rootStoreInstance
        if (deviceToken && deviceToken !== walletProfileStore.device) {
            // if device token changed, update the server
            await walletProfileStore.setDevice(deviceToken)
        }
        return deviceToken || null
    } catch (e: any) {
        log.warn('[refreshDeviceToken] Could not get the device token', {message: e.message})
        return null
    }
}

const initNotifications = async () => {
    const enabled = await areNotificationsEnabled()
    log.debug(`[initNotifications] Visible notifications are ${enabled ? 'enabled' : 'disabled'}.`)

    await refreshDeviceToken()

    const {walletProfileStore} = rootStoreInstance
    messaging().onTokenRefresh(token => {
        if(token !== walletProfileStore.device) {
            walletProfileStore.setDevice(token)
        }
    })

    if(Platform.OS === 'android') {
    
        notifee.isChannelCreated(DEFAULT_CHANNEL_ID).then(isCreated => {
            if (!isCreated) {
                notifee.createChannel({
                id: DEFAULT_CHANNEL_ID,
                name: DEFAULT_CHANNEL_NAME,
                vibration: true,
                importance: AndroidImportance.HIGH,
                })
            }
        })      
    
        // Always: for an existing channel this only updates its name
        notifee.createChannel({
            id: NWC_CHANNEL_ID,
            name: NWC_CHANNEL_NAME,
            sound: 'default',
        })

        notifee.isChannelCreated(TASK_QUEUE_CHANNEL_ID).then(isCreated => {
            if (!isCreated) {
                notifee.createChannel({
                id: TASK_QUEUE_CHANNEL_ID,
                name: TASK_QUEUE_CHANNEL_NAME,
                sound: 'default',
                })
            }
        })

        notifee.isChannelCreated(TEST_CHANNEL_ID).then(isCreated => {
            if (!isCreated) {
                notifee.createChannel({
                id: TEST_CHANNEL_ID,
                name: TEST_CHANNEL_NAME,
                sound: 'default',
                })
            }
        })  
    } else {
        await notifee.setNotificationCategories([
            {
                id: DEFAULT_CHANNEL_ID,              
            },
            {
                id: NWC_CHANNEL_ID,              
            },
            {
                id: TASK_QUEUE_CHANNEL_ID,              
            },
        ]);
    }

}

// Remote notification receive handler
const onForegroundNotification = async function(remoteMessage: FirebaseMessagingTypes.RemoteMessage) {
    log.trace('[onForegroundNotification]', {remoteMessage})
    try {

        const remoteData = await _getRemoteData(remoteMessage)

        // Process notification about incoming lightning address / zap payment
        if(remoteData.type === 'NotifyReceiveToLnurlData') {
            return _receiveToLnurlHandler(remoteData)    
        }

        // Process NWC request notified by FCM message by dedicated queue to avoid race condition
        // when starting foreground service
        if(remoteData.type === 'NotifyNwcRequestData') {
            const now = new Date().getTime()

            addNwcQueueTask(
                `_nwcRequestHandler-${now}`,
                async () => await _nwcRequestHandler(remoteData)
            )

            return
        }

        // Standing order payments share the NWC queue: no two payments select proofs at once
        if(remoteData.type === 'NotifyStandingOrderData') {
            const {orderRef, dueAt} = (remoteData as NotifyStandingOrderData).data
            addNwcQueueTask(
                `_standingOrderHandler-${orderRef}-${dueAt}`,
                async () => await _standingOrderHandler(remoteData)
            )
            return
        }

        throw new AppError(Err.VALIDATION_ERROR, 'Unknown remoteData.type', {remoteData})       
        
    } catch (e: any) {
        log.error(e.name, e.message)
    }
  
}

const onBackgroundNotification = async function(remoteMessage: FirebaseMessagingTypes.RemoteMessage) {
    log.trace('[onBackgroundNotification]', {remoteMessage})
    try {

        const remoteData = await _getRemoteData(remoteMessage)

        // Process notification about incoming lightning address / zap payment
        if(remoteData.type === 'NotifyReceiveToLnurlData') {
            return _receiveToLnurlHandler(remoteData)          
        }

        // Process NWC request notified by FCM message by dedicated queue to avoid race condition
        // when starting foreground service
        if(remoteData.type === 'NotifyNwcRequestData') {
            const now = new Date().getTime()
            
            addNwcQueueTask(
                `_nwcRequestHandler-${now}`,
                async () => await _nwcRequestHandler(remoteData)
            )           
            
            return
        }

        // Standing order payments share the NWC queue: no two payments select proofs at once
        // Awaited: on Android the headless task (and with it the process) ends when this handler
        // resolves. Unlike NWC, a standing order run starts no foreground service, so returning
        // early lets Android freeze the app mid-payment until the user opens it.
        if(remoteData.type === 'NotifyStandingOrderData') {
            const {orderRef, dueAt} = (remoteData as NotifyStandingOrderData).data
            await addNwcQueueTask(
                `_standingOrderHandler-${orderRef}-${dueAt}`,
                async () => await _standingOrderHandler(remoteData)
            )
            return
        }

        throw new AppError(Err.VALIDATION_ERROR, 'Unknown remoteData.type', {remoteData})       
        
    } catch (e: any) {
        log.error(e.name, e.message)
    }  
}


const _receiveToLnurlHandler = async function(remoteData: NotifyReceiveToLnurlData) {   
    const {amount, unit, comment, zapSenderProfile} = remoteData.data
    const currencyCode = getCurrency(unit as MintUnit).code

    await createLocalNotification(
        Platform.OS === 'android' ? `<b>⚡${formatCurrency(amount, currencyCode)} ${currencyCode}</b> incoming!` : `⚡${formatCurrency(amount, currencyCode)} ${currencyCode} incoming!`,
        Platform.OS === 'android' ? `${zapSenderProfile ? 'Zap' : 'Payment'} from <b>${zapSenderProfile?.nip05 || 'unknown payer'}</b> is ready to be received.${comment ? ' Message from sender: ' + comment : ''}` : `${zapSenderProfile ? 'Zap' : 'Payment'} from ${zapSenderProfile?.nip05 || 'unknown payer'} is ready to be received.${comment ? ' Message from sender: ' + comment : ''}`,
        zapSenderProfile?.picture       
    )
}


const _nwcRequestHandler = async function(remoteData: NotifyNwcRequestData) {
    log.trace('[_nwcRequestHandler] start')

    const {requestEvent} = remoteData.data
    const {nwcStore} = rootStoreInstance

    if(nwcStore.all.length === 0) {
        // Lean cold-wake hydration: skip the keychain JWT (NWC never uses it) and
        // the bulk proof load. Read-only commands (get_balance) read SQLite;
        // mutating commands call proofsStore.ensureProofsLoaded() on demand. The
        // foreground app-open runs a FULL setup and SQLite is authoritative, so
        // anything skipped here is reconciled when the user opens the app.
        await setupRootStore(rootStoreInstance, { skipTokens: true, skipProofs: true })
    }

    // Process the command carried IN the push payload directly — no need to wait
    // for the WebSocket listener to re-fetch it from the relay. This dedup-marks
    // the event, so the follow-up listener started below skips it. Must run
    // BEFORE createNwcListenerNotification so the same event can't be processed
    // twice.
    nwcStore.receivePushedEvent(requestEvent)

    // Keep a short-lived listener open for any follow-up commands that arrive in
    // the next window without their own push (faster than push round-trips).
    await createNwcListenerNotification()

}

const _standingOrderHandler = async function(remoteData: NotifyStandingOrderData) {
    const {orderRef, dueAt} = remoteData.data
    log.trace('[_standingOrderHandler] start', {orderRef, dueAt})

    if(!rootStoreInstance.userSettingsStore.isOnboarded) {
        // Same lean cold wake as NWC; the run loads proofs only when it pays
        await setupRootStore(rootStoreInstance, { skipTokens: true, skipProofs: true })
    }

    // Lazy import: the runner pulls in the wallet operations graph
    const {StandingOrderRunner} = await import('./standingOrders/standingOrderRunner')
    await StandingOrderRunner.runPeriod(orderRef, dueAt)
}

const _getRemoteData = async function(remoteMessage: FirebaseMessagingTypes.RemoteMessage) {

    const {encrypted} = remoteMessage.data!

    if (!encrypted) {
        throw new AppError(Err.VALIDATION_ERROR, 'Unknown remote message data received', {data: remoteMessage.data})
    }

    const {walletStore} = rootStoreInstance
    const keys = (await walletStore.getCachedWalletKeys()).NOSTR
    const serverPubkey = MINIBIT_SERVER_NOSTR_PUBKEY
    const decrypted = await NostrClient.decryptNip04(serverPubkey, encrypted as string, keys)

    if (!decrypted) {
        throw new AppError(Err.VALIDATION_ERROR, 'Unknown remote message data received', {data: remoteMessage.data})
    }

    return JSON.parse(decrypted)
}


// Foreground service creation for Android long running tasks
const createTaskNotification = async function (body: string, data: {task: string, data?: any}) {
    log.trace('Start', {body, data}, 'createTaskNotification')
    
    const isChannelCreated = await notifee.isChannelCreated(TASK_QUEUE_CHANNEL_ID)
    if (!isChannelCreated) {
        await notifee.createChannel({
            id: TASK_QUEUE_CHANNEL_ID,
            name: TASK_QUEUE_CHANNEL_NAME,
            sound: 'default',
        })
    }    
        
    return notifee.displayNotification({
        title: TASK_QUEUE_CHANNEL_NAME,
        body,
        android: {
            channelId: TASK_QUEUE_CHANNEL_ID,
            asForegroundService: true,
            // ~3 min Android cap (ANR past that); these tasks finish well within it.
            foregroundServiceTypes: [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE],
            largeIcon: minibitsPngIcon,
            importance: AndroidImportance.HIGH,
            progress: {
                indeterminate: true,
            },
            actions: [
                {
                  title: 'Stop',
                  pressAction: {
                    id: 'stop',
                  },
                },
            ],
        },
        ios: {
            categoryId: TASK_QUEUE_CHANNEL_ID,
        },
        data
    })
}


const createNwcListenerNotification = async function () {
    const {nwcStore} = rootStoreInstance
            
    const notifications = await getDisplayedNotifications()
    
    if(notifications.some(n => n.notification.title && n.notification.title === NWC_LISTENER_NAME)) {

        if(Platform.OS === 'android') {
            log.debug('[createNwcListenerNotification] Android foreground service is already running, quit...', NWC_LISTENER_NAME)
        } else {
            if(nwcStore.nwcSubscription) {
                log.debug('[createNwcListenerNotification] iOS nwc subscription is already running, quit...', NWC_LISTENER_NAME)
            } else {
                log.debug('[createNwcListenerNotification] iOS nwc subscription not found in the state, restarting...', NWC_LISTENER_NAME)
                nwcStore.listenForNwcEvents()
            }
        }

        return
    }

    
    if(Platform.OS === 'android') {
        const isChannelCreated = await notifee.isChannelCreated(NWC_CHANNEL_ID)
        if (!isChannelCreated) {
            await notifee.createChannel({
                id: NWC_CHANNEL_ID,
                name: NWC_CHANNEL_NAME,
                sound: 'default',
            })
        }   
    } 
        
    let listenerNotification: string | undefined = undefined

    try {
        listenerNotification = await notifee.displayNotification({
            title: NWC_LISTENER_NAME,
            body: 'Checking for payment requests...',
            android: {
                channelId: NWC_CHANNEL_ID,
                asForegroundService: true,
                // Matches the type notifee's manifest declares. Android caps it at ~3 min
                // (ANR past that); the listener closes itself within 30s.
                foregroundServiceTypes: [AndroidForegroundServiceType.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE],
                largeIcon: minibitsPngIcon,
                importance: AndroidImportance.HIGH,
                /*progress: {
                    indeterminate: true,
                },*/
                actions: [
                    {
                    title: 'Stop',
                    pressAction: {
                        id: 'stop',
                    },
                    },
                ],
            },
            ios: {
                categoryId: NWC_CHANNEL_ID,
            },
            data: {task: LISTEN_FOR_NWC_EVENTS}
        })
    } catch (e: any) {
        // Most likely ForegroundServiceStartNotAllowedException: the OS background
        // FGS-start grace window (granted by the high-priority FCM push) expired
        // before we reached here. Nothing started, so release any pay_invoice that
        // may be waiting on the listener lifetime and bail — do NOT start the poll,
        // or it would call stopForegroundService() on a service that never ran.
        log.warn('[createNwcListenerNotification] Failed to start foreground service', {message: e.message})
        EventEmitter.emit('ev_nwcListenerClosing', undefined)
        return
    }

    if(Platform.OS === 'ios') {
        nwcStore.listenForNwcEvents()
    }

    // Adaptive lifetime: close ~8s after the SyncQueue goes idle (no NWC command
    // queued or running), capped at 30s. An in-flight task keeps the window open
    // (never closes mid-pay_invoice) and each follow-up command extends it. This
    // trims the idle tail versus flatly holding the foreground service / WS
    // subscription for the full 30s after a single quick command.
    const startedAt = Date.now()
    const HARD_CAP_MS = 30 * 1000
    const IDLE_GRACE_MS = 10 * 1000
    let lastBusyAt = Date.now()

    // Defensive: kill any leftover poll from a prior listener so we never run two
    // teardown loops against the one shared foreground service. Record this
    // listener's notification id so closeNwcListener (poll or Stop action) can
    // cancel it on iOS.
    if (_nwcListenerPoll) {
        clearInterval(_nwcListenerPoll)
        _nwcListenerPoll = undefined
    }
    _nwcListenerNotificationId = listenerNotification

    _nwcListenerPoll = setInterval(async () => {
        const inFlight = SyncQueue.getSyncQueue().getAllTasksDetails(['idle', 'running']).length
        const now = Date.now()
        if (inFlight > 0) {
            lastBusyAt = now
        }
        const idleFor = now - lastBusyAt
        const elapsed = now - startedAt

        if (elapsed >= HARD_CAP_MS || (inFlight === 0 && idleFor >= IDLE_GRACE_MS)) {
            log.trace('[createNwcListenerNotification] Closing NWC listener', {elapsed, idleFor, inFlight})
            await closeNwcListener()
        }
    }, 2000)
}


// Local notification creation. A repeated id replaces the shown notification silently.
const createLocalNotification = async function (title: string, body: string, largeIcon?: string, id?: string) {
    log.trace('Start', {title, body, largeIcon}, 'createLocalNotification')
    // Request permissions (required for iOS)
    if(Platform.OS === 'ios') {
      await notifee.requestPermission()
    }
    
    const isChannelCreated = await notifee.isChannelCreated(DEFAULT_CHANNEL_ID)
    if (!isChannelCreated) {
        await notifee.createChannel({
            id: DEFAULT_CHANNEL_ID,
            name: DEFAULT_CHANNEL_NAME,
            sound: 'default',
        })
    }

    // Display a notification
    if(largeIcon) {
        const notificationId = await notifee.displayNotification({
            ...(id ? {id} : {}), // notifee rejects an explicit undefined id
            title,
            body,
            android: {
              channelId: DEFAULT_CHANNEL_ID,
              onlyAlertOnce: !!id,
              color: colors.palette.success200,
              largeIcon,
              pressAction: {
                id: 'default',
              },
            },
            ios: {
                categoryId: DEFAULT_CHANNEL_ID,
            },
        })

        return notificationId
    } else {
        const notificationId = await notifee.displayNotification({
            ...(id ? {id} : {}), // notifee rejects an explicit undefined id
            title,
            body,
            android: {
              channelId: DEFAULT_CHANNEL_ID,
              onlyAlertOnce: !!id,
              color: colors.palette.success200,
              pressAction: {
                id: 'default',
              },
            },
            ios: {
                categoryId: DEFAULT_CHANNEL_ID,
            },
        })
        
        return notificationId
    }    
}


const getDisplayedNotifications = async function (): Promise<DisplayedNotification[]> {
    const notifications = await notifee.getDisplayedNotifications()
    return notifications
}


const areNotificationsEnabled = async function (): Promise<boolean> {
  const settings = await notifee.getNotificationSettings()

  if (settings.authorizationStatus == AuthorizationStatus.AUTHORIZED) {
    return true
  } 
  
  return false
}


const stopForegroundService = async function (): Promise<void> {
    try {
        await notifee.stopForegroundService()
        log.trace('[stopForegroundService] completed')
    } catch (e: any) {
        // notifee throws if no foreground service is currently running (already
        // stopped by a finished task, the Stop action, or a prior teardown).
        // Harmless — callers treat stopping as best-effort and idempotent.
        log.warn('[stopForegroundService] Failed to stop foreground service', {message: e.message})
    }
}


const cancelNotification = async function (id: string): Promise<void> {    
    await notifee.cancelNotification(id)
    log.trace('[cancelNotification]', {id})
}

export const NotificationService = {
    initNotifications,
    refreshDeviceToken,
    createTaskNotification,
    createNwcListenerNotification,
    createLocalNotification,
    onBackgroundNotification,
    onForegroundNotification,    
    areNotificationsEnabled,
    getDisplayedNotifications,
    stopForegroundService,
    closeNwcListener,
    addNwcQueueTask,
}