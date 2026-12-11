// logService.ts
import {
    logger,
    consoleTransport,
    transportFunctionType,
} from "react-native-logs"
import {
    APP_ENV,
    SENTRY_DSN,
    JS_BUNDLE_VERSION,    
    ANDROID_VERSION_NAME,    
} from '@env'
import { lightFormat } from 'date-fns'
import * as Sentry from '@sentry/react-native'
import { LogLevel } from './log/logTypes'
import { Platform } from "react-native"
import AppError, { Err } from "../utils/AppError"

/**
 * The user's log settings, resolved on USE via a deferred require.
 *
 * Deliberately NOT a top-level `import { rootStoreInstance } from '../models'`.
 * That import inverted the dependency graph — logService is a leaf that nearly
 * everything imports, the model layer included (Mint -> theme -> services ->
 * logService) — and `models/index` EAGERLY instantiates the root store at module
 * scope (useStores.ts). So importing models from here re-entered that
 * instantiation while RootStore.ts was still evaluating, read `RootStoreModel` as
 * undefined, and threw during import. Whether that happened came down purely to
 * which module the process loaded first: the app has an entry order that gets away
 * with it, a test importing a model directly does not. That is why the model layer
 * could not be instantiated in a test at all.
 *
 * `require` is memoized by the module system, so this costs nothing after the
 * first call, and by the time anything logs the graph is fully built.
 *
 * The tidier end state is inversion — have startup hand the logger a settings
 * provider, so a leaf service stops reaching for the root store.
 */
const userSettings = () => require('../models').rootStoreInstance.userSettingsStore

if (!__DEV__) {
    Sentry.init({
        dsn: SENTRY_DSN,
        environment: APP_ENV,
        release: Platform.OS === 'android' ? `minibits_wallet_android@${JS_BUNDLE_VERSION}` : `minibits_wallet_ios@${JS_BUNDLE_VERSION}`,
        dist: ANDROID_VERSION_NAME,
        beforeSend: function (event, hint) {
            const exception = hint.originalException
            if (exception instanceof AppError && exception.name) {
                event.fingerprint = [exception.name.toString()]
            }
            return event
        },
        // Sentry records request urls on its own, bypassing our logger
        beforeBreadcrumb: function (breadcrumb) {
            if (typeof breadcrumb.data?.url === 'string') {
                breadcrumb.data.url = redactSensitive(breadcrumb.data.url)
            }
            return breadcrumb
        },
        enableLogs: true,
    })
}

// === Options interface (used in transportOptions) ===
interface TransportOptions {
    SENTRY?: typeof Sentry
}

// === Type-safe mappings ===
const levelPriority: Record<LogLevel, number> = {
    [LogLevel.TRACE]: 0,
    [LogLevel.DEBUG]: 1,
    [LogLevel.INFO]: 2,
    [LogLevel.WARN]: 3,
    [LogLevel.ERROR]: 4,
}

const levelToSentry: Record<LogLevel, Sentry.SeverityLevel> = {
    [LogLevel.TRACE]: 'debug',
    [LogLevel.DEBUG]: 'debug',
    [LogLevel.INFO]: 'info',
    [LogLevel.WARN]: 'warning',
    [LogLevel.ERROR]: 'error',
}

const redactSensitive = (text: string): string => {
    if (!text) return text
    return text
        .replace(/lnurl1?[ac-hj-np-z02-9]{30,}/gi, 'lnurl[redacted]')
        .replace(/nsec1[ac-hj-np-z02-9]{20,}/gi, 'nsec1[redacted]')
        // cashu tokens are base64url (v4 CBOR / v3 JSON), not bech32
        .replace(/cashu[AB][A-Za-z0-9_-]{40,}/g, 'cashu[redacted]')
        // seedHash in urls (/seedHash/<hex>) and strings, it alone is enough to recover a profile
        .replace(/(seedHash\W{1,10})[0-9a-f]{64}/gi, '$1[redacted]')
        // JWTs (header.payload.signature)
        .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[jwt redacted]')
}

// Object keys whose values must never be logged in cleartext (case-insensitive).
const SENSITIVE_KEYS = new Set([
    'seed', 'seedhash', 'mnemonic',
    'privatekey', 'privkey', 'nsec', 'password',
    'accesstoken', 'refreshtoken', 'token', 'tokens', 'inputtoken', 'outputtoken',
    'secret', 'sig', 'signature', 'dleq', 'c',
])

const REDACT_MAX_DEPTH = 6

// Recursively redact sensitive keys and string patterns from a params object.
const redactParams = (value: any, depth = 0, seen = new WeakSet<object>()): any => {
    if (value === null || value === undefined) return value
    if (typeof value === 'bigint') return value.toString()
    if (typeof value === 'string') return redactSensitive(value)
    if (typeof value !== 'object') return value
    if (seen.has(value)) return '[Circular]'
    if (depth >= REDACT_MAX_DEPTH) return '[Truncated]'
    seen.add(value)

    if (Array.isArray(value)) return value.map((v) => redactParams(v, depth + 1, seen))

    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(value)) {
        out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? '[redacted]' : redactParams(v, depth + 1, seen)
    }
    return out
}

// Insert a space after a leading "[Tag]" when the author forgot one, e.g. "[getInstance]MMKV…".
const fixTagSpacing = (s: string): string => s.replace(/^(\[[^\]]+\])(?=\S)/, '$1 ')

const safeStringify = (msg: any): string => {
    try {
        if (msg === null || msg === undefined) return 'null'
        if (typeof msg === 'string') return redactSensitive(fixTagSpacing(msg))
        if (msg instanceof Error) return `${msg.name}: ${redactSensitive(msg.message)}\n${msg.stack || ''}`
        // Leading space guarantees separation from the preceding message arg.
        return ' ' + JSON.stringify(redactParams(msg), null, 2)
    } catch {
        return '[Unserializable]'
    }
}


const extractFromArray = (arr: any[]): { message: string; params: Record<string, any> } => {
    const strings: string[] = []
    const objects: Record<string, any>[] = []

    for (const item of arr) {
        if (typeof item === 'string') strings.push(redactSensitive(item))
    }



    return {
        message: strings.length > 0 ? strings.join(' ') : '[No message]',
        params: arr[1] && typeof arr[1] === 'object' ? arr[1] : {},
    }
}


const customSentryTransport: transportFunctionType<TransportOptions> = async (props) => {
    if (!userSettings().isLoggerOn) return true

    const level = props.level.text as LogLevel
    const rawMessage = props.rawMsg

    let message = ''
    let params: Record<string, any> = {}

    // === Extract message + params safely ===
    if (typeof rawMessage === 'string') {

        message = redactSensitive(rawMessage)

    } else if (Array.isArray(rawMessage)) {

        const { message: msg, params: p } = extractFromArray(rawMessage)
        message = msg
        params = p

    } else if (rawMessage instanceof Error) {

        message = redactSensitive(rawMessage.message)
        if (rawMessage instanceof AppError) {
            params = rawMessage.params ?? {}
        }
        // For native JS Errors: preserve stack, don't override
        if ('stack' in rawMessage) {
            params.stack = rawMessage.stack?.slice(0, 200)
        }
    } else if (rawMessage && typeof rawMessage === 'object') {
        message = '[Object logged]'
        params = rawMessage
    }

    // Normalize readability + strip secrets before anything leaves the device.
    message = fixTagSpacing(message)
    params = redactParams(params)

    //console.log(`[${level}] ${message}`, params)

    // === ERROR LEVEL: Send real exception with full context ===
    if (level === LogLevel.ERROR) {
        let errorToSend: Error

        if (rawMessage instanceof Error) {
            // Preserve original error (AppError or native JS Error)
            errorToSend = rawMessage
        } else {
            // Only fallback if no real error was passed
            errorToSend = new Error(message)
        }

        Sentry.captureException(errorToSend, {
            contexts:{ params },
            tags: { source: 'logger' },
            // Optional: improve grouping if needed
            // fingerprint: rawMessage instanceof AppError ? [rawMessage.code] : undefined,
        })

        return true
    }

    // === Non-error levels: structured breadcrumbs via logger (or addBreadcrumb) ===
    const currentPriority = levelPriority[level]
    const minPriority = levelPriority[userSettings().logLevel as LogLevel] ?? levelPriority[LogLevel.WARN]
    if (currentPriority < minPriority) return true

    switch (level) {
        case LogLevel.TRACE:
        case LogLevel.DEBUG:
            Sentry.logger.debug(message, params)
            break
        case LogLevel.INFO:
            Sentry.logger.info(message, params)
            break
        case LogLevel.WARN:
            Sentry.logger.warn(message, params)
            break
    }

    return true
}

// === Create logger ===
const log = logger.createLogger({
    severity: __DEV__ ? LogLevel.TRACE : LogLevel.DEBUG,
    levels: {
        trace: 0,
        debug: 1,
        info: 2,
        warn: 3,
        error: 4,
    },
    transport: __DEV__ ? consoleTransport : customSentryTransport,
    transportOptions: {
        SENTRY: Sentry,
    } as TransportOptions,
    dateFormat: () => `${lightFormat(new Date(), 'HH:mm:ss.SSS')} | `,
    stringifyFunc: safeStringify,
    async: true,
    asyncFunc: (transport: any) => setTimeout(transport, 0),
})

/**
 * Always-on operational signal for rare events worth monitoring in production —
 * e.g. a recovery path running and succeeding. Sent to Sentry Logs at info level
 * REGARDLESS of the user-selected logLevel (which defaults to ERROR, so plain
 * log.info never leaves the device), without creating an error event/issue.
 * Still honors isLoggerOn and the same redaction as every other log.
 */
const logMilestone = (message: string, params: Record<string, any> = {}): void => {
    if (__DEV__) {
        log.info(message, params)
        return
    }
    if (!userSettings().isLoggerOn) return
    Sentry.logger.info(redactSensitive(fixTagSpacing(message)), redactParams(params))
}

export { log, logMilestone, redactSensitive }