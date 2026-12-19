import { JSONInt } from "@cashu/cashu-ts"
import AppError, { Err } from "../utils/AppError"
import { log } from "./logService"
import {
    MINIBITS_SERVER_API_HOST,
    JS_BUNDLE_VERSION,    
} from '@env'
import { WalletProfileRecord } from "../models/WalletProfileStore"
import { CurrencyCode } from "./wallet/currency"
import type { AvatarSelection } from "../utils/avatar"
import { rootStoreInstance } from "../models"
import { AuthChallengeResponse, TokenPair, VerifyChallengeResponse } from "../models/AuthStore"
import type { ServerStandingOrder, StandingOrderSchedule } from "./standingOrders/types"
 // refresh

type MinibitsRequestArgs = {
	method: 'POST' | 'PUT' | 'DELETE' | 'GET'
	body?: Record<string, unknown>
	headers?: Record<string, string>
	jwtAuthRequired?: boolean
    jwtAccessToken?: string
}

type MinibitsRequestOptions = MinibitsRequestArgs & Omit<RequestInit, 'body' | 'headers' | 'method'>

const { authStore } = rootStoreInstance


const getAuthChallenge = async function (pubkey: string, deviceId?: string | null) {
    const challengeUrl = `${MINIBITS_SERVER_API_HOST}/auth/challenge`
    const challengeBody = { pubkey, deviceId }
    
    const challengeResponse: AuthChallengeResponse = await fetchApi(challengeUrl, {
        method: 'POST',
        body: challengeBody,
        jwtAuthRequired: false
    })

    return challengeResponse
}


const verifyAuthChallenge = async function (pubkey: string, challenge: string, signature: string, deviceId?: string | null) {
    const verifyUrl = `${MINIBITS_SERVER_API_HOST}/auth/verify`
    const verifyBody = {
        pubkey,
        challenge,
        signature,
        deviceId,            
    }

    const verifyChallengeResponse: VerifyChallengeResponse = await fetchApi(verifyUrl, {
        method: 'POST',
        body: verifyBody,
        jwtAuthRequired: false
    })

    return verifyChallengeResponse
}


const refreshTokens = async function (refreshToken: string) {
    const refreshUrl = `${MINIBITS_SERVER_API_HOST}/auth/refresh`
    const refreshBody = {
        refreshToken
    }

    const newTokens: TokenPair = await fetchApi(refreshUrl, {
        method: 'POST',
        body: refreshBody,
        jwtAuthRequired: false
    })

    return newTokens
}


const logout = async function (refreshToken: string) {
    const logoutUrl = `${MINIBITS_SERVER_API_HOST}/auth/logout`
    const logoutBody = {
        refreshToken
    }

    await MinibitsClient.fetchApi(logoutUrl, {
        method: 'POST',
        body: logoutBody,
        jwtAuthRequired: false
    })

    return
}


// server renders and stores the PNG from the selected avatar traits
const updateWalletAvatar = async function (avatar: AvatarSelection) {
    const url = MINIBITS_SERVER_API_HOST + '/profile/avatar'

    return await fetchApi(url, {
        method: 'PUT',
        body: {avatar},
        jwtAuthRequired: true,
    }) as WalletProfileRecord
}


const createWalletProfile = async function (walletId: string, seedHash: string) {    
    const url = MINIBITS_SERVER_API_HOST + '/profile'
    const method = 'POST'    
    
    const body = {
        walletId,
        seedHash
    }
    
    log.trace('[createWalletProfile]', `Create new profile`, {url})
    
    const walletProfile = await fetchApi(url, {
        method,        
        body,
        jwtAuthRequired: true
    }) as WalletProfileRecord

    log.info('[createWalletProfile]', `Created new profile`, {walletProfile})

    return walletProfile
}

// what is passed in {update} gets updated
const updateWalletProfile = async function (update: {name?: string}) {    
    const url = MINIBITS_SERVER_API_HOST + '/profile'
    const method = 'PUT'    
    const { name } = update
    
    const body = {       
        name,
    }        

    const walletProfile = await fetchApi(url, {
        method,        
        body,
        jwtAuthRequired: true
    }) as WalletProfileRecord

    log.trace('[updateWalletProfile]', `Updated wallet profile`, {update})

    return walletProfile
}


export type NewPubkeyProof = {newPubkeyChallenge: string, newPubkeySignature: string}

// moves a profile with own nostr keys back to its default walletId@minibits.cash address under newPubkey
const resetWalletProfile = async function (newPubkey: string, proof: NewPubkeyProof) {
    const url = MINIBITS_SERVER_API_HOST + '/profile/reset'

    const walletProfile = await fetchApi(url, {
        method: 'PUT',
        body: { newPubkey, ...proof },
        jwtAuthRequired: true
    }) as WalletProfileRecord

    log.info('[resetWalletProfile]', `Reset wallet profile`, {nip05: walletProfile.nip05, newPubkey})

    return walletProfile
}


const updateDeviceToken = async function (deviceToken: string) {    
    const url = MINIBITS_SERVER_API_HOST + '/profile' 
    const method = 'PUT'    
    
    
    const body = {            
        deviceToken
    }        

    const walletProfile = await fetchApi(url + `/deviceToken`, {
        method,        
        body,
        jwtAuthRequired: true
    }) as WalletProfileRecord

    log.info('[updateDeviceToken]', `Updated wallet deviceToken`, walletProfile.device)

    return walletProfile
}

// recover profile address, avatar and seedHash from former profile (if exists, otherwise only seedHash is linked) to the current one.
// newPubkey is the NIP-06 derived pubkey from the recovered mnemonic - server will rotate profile to this pubkey
const recoverProfile = async function (seedHash: string, newPubkey: string, proof: NewPubkeyProof) {
    const url = MINIBITS_SERVER_API_HOST + '/profile'
    const method = 'PUT'

    const body = { seedHash, newPubkey, ...proof }

    const walletProfile = await fetchApi(url + `/recover`, {
        method,
        body,
        jwtAuthRequired: true
    }) as WalletProfileRecord

    log.info('[recoverProfile]', `Recovered wallet profile `, {walletAddress: walletProfile.nip05, newPubkey})

    return walletProfile
}

// recover address only from the profile identified by seedHash to the current profile
// keep current avatar, seed and nostr keys.
// proof is signed by the key derived from the seed phrase the address belongs to
const recoverAddress = async function (seedHash: string, seedPubkey: string, proof: NewPubkeyProof) {
    const url = MINIBITS_SERVER_API_HOST + '/profile'
    const method = 'PUT'

    const body = {
        seedHash,
        seedPubkey,
        seedPubkeyChallenge: proof.newPubkeyChallenge,
        seedPubkeySignature: proof.newPubkeySignature,
    }

    const walletProfile = await fetchApi(url + `/recoverAddress`, {
        method,
        body,
        jwtAuthRequired: true
    }) as WalletProfileRecord

    log.info('[recoverAddress]', `Recovered wallet address`, {seedHash, nip05: walletProfile.nip05})

    return walletProfile
}

// TODO remove 
/*const getWalletProfile = async function (pubkey: string) {    
    const url = MINIBITS_SERVER_API_HOST + '/profile' 
    const method = 'GET'    

    const walletProfile = await fetchApi(url, {
        method,
        jwtAuthRequired: true    
    }) as WalletProfileRecord

    log.trace('[getWalletProfile]', `Got response`, walletProfile?.pubkey || null)

    return walletProfile
}


const getWalletProfileByNip05 = async function (nip05: string) {    
    const url = MINIBITS_SERVER_API_HOST + '/profile'
    const method = 'GET'    

    const walletProfile = await fetchApi(url + `/nip05/${nip05}`, {
        method,
        jwtAuthRequired: true       
    }) as WalletProfileRecord

    log.trace('[getWalletProfileByNip05]', `Got response`, walletProfile?.walletId || null)

    return walletProfile
} */


const getWalletProfileBySeedHash = async function (seedHash: string) {    
    const url = MINIBITS_SERVER_API_HOST + '/profile'
    const method = 'GET'    

    const walletProfile = await fetchApi(url + `/seedHash/${seedHash}`, {
        method,
        jwtAuthRequired: true          
    }) as WalletProfileRecord

    log.trace('[getWalletProfileBySeedHash]', `Got response`, walletProfile?.walletId || null)

    return walletProfile
}


const createDonation = async function (amount: number, memo: string, pubkey: string) {    
    const url = MINIBITS_SERVER_API_HOST + '/donation' 
    const method = 'POST'    
    
    const body = {
        amount,
        memo,
        pubkey
    }        

    const invoice = await fetchApi(url, {
        method,        
        body,
        jwtAuthRequired: true
    }) as {
        payment_hash: string, 
        payment_request: string
    }

    log.info(`[createDonation] Created new donation invoice`, {invoice})

    return invoice
}


const checkDonationPaid = async function (paymentHash: string) {    
    const url = MINIBITS_SERVER_API_HOST + '/donation'      
    const method = 'GET'    

    const donationPaid = await fetchApi(url + `/${paymentHash}`, {
        method,
        jwtAuthRequired: true         
    }) as {paid: boolean}

    log.info(`[checkDonationPaid] Got response`, donationPaid)

    return donationPaid
}


const createClaim = async function (seedHash: string, batchFrom?: number) {    
    const url = MINIBITS_SERVER_API_HOST + '/claim' 
    const method = 'POST'    
    
    const body = {        
        seedHash,        
        batchFrom
    }
    
    // log.trace('[createClaim]', body)

    const claimedTokens = await fetchApi(url, {
        method,        
        body,
        jwtAuthRequired: true
    }) as Array<{
        token: string, 
        zapSenderProfile?: string, 
        zapRequest?: string
    }>

    log.debug(`[minibitsClient.createClaim] Got claim response`)

    return claimedTokens
}


const getExchangeRate = async function (currency: CurrencyCode) {    
    const url = MINIBITS_SERVER_API_HOST + '/rate'      
    const method = 'GET'    

    const rate = await fetchApi(url + `/${currency}`, {
        method,
        jwtAuthRequired: true            
    }) as {currency: CurrencyCode, rate: number}

    log.debug(`[getExchangeRate] Got response`, rate)

    return rate
}


// ── Standing orders ──────────────────────────────────────────────────────────
// The server keeps only the schedule and an opaque encrypted backup; payee and amount
// never leave the device in the clear. All calls act on the caller's own orders.

/** The push token the server sends this profile's pushes to (own profile only). */
const getRegisteredDeviceToken = async function (): Promise<string | null> {
    const profile = await fetchApi(MINIBITS_SERVER_API_HOST + '/profile', {
        method: 'GET',
        jwtAuthRequired: true,
    }) as {deviceToken?: string | null}

    return profile.deviceToken ?? null
}

/** Create or replace the schedule. Also reactivates an order stopped by failures; keeps pause and backup. */
const putStandingOrder = async function (orderRef: string, schedule: StandingOrderSchedule) {
    const body: Record<string, unknown> = {orderRef, interval: schedule.interval, startAt: schedule.startAt}
    if (schedule.endAt) body.endAt = schedule.endAt
    if (schedule.runs) body.runs = schedule.runs

    return await fetchApi(MINIBITS_SERVER_API_HOST + '/standingOrder', {
        method: 'PUT',
        body,
        jwtAuthRequired: true,
    }) as ServerStandingOrder
}

/** The caller's orders, sorted by nextRunAt. */
const getStandingOrders = async function () {
    return await fetchApi(MINIBITS_SERVER_API_HOST + '/standingOrders', {
        method: 'GET',
        jwtAuthRequired: true,
    }) as ServerStandingOrder[]
}

/** Safe to repeat: deleted is 0 when the order was already gone. */
const deleteStandingOrder = async function (orderRef: string) {
    return await fetchApi(MINIBITS_SERVER_API_HOST + `/standingOrder/${encodeURIComponent(orderRef)}`, {
        method: 'DELETE',
        jwtAuthRequired: true,
    }) as {deleted: 0 | 1}
}

/** Set the backup, or remove it with null. Changes nothing else; 404 if the order does not exist. */
const putStandingOrderBackup = async function (orderRef: string, encryptedOrder: string | null) {
    return await fetchApi(MINIBITS_SERVER_API_HOST + `/standingOrder/${encodeURIComponent(orderRef)}/encryptedOrder`, {
        method: 'PUT',
        body: {encryptedOrder},
        jwtAuthRequired: true,
    }) as {orderRef: string, isBackedUp: boolean}
}

/** Pause or resume. Resuming schedules the next run after now; 404 if the order does not exist. */
const putStandingOrderPaused = async function (orderRef: string, isPaused: boolean) {
    return await fetchApi(MINIBITS_SERVER_API_HOST + `/standingOrder/${encodeURIComponent(orderRef)}/paused`, {
        method: 'PUT',
        body: {isPaused},
        jwtAuthRequired: true,
    }) as ServerStandingOrder
}


const fetchApi = async (url: string, options: MinibitsRequestOptions, timeout = 15000) => { //ms
    log.debug('[fetchApi] HTTP request', {url})
    
    const controller = new AbortController()
    // JSONInt keeps cashu-ts Amount values (e.g. proof amounts) as JSON numbers, not strings
    const body = options.body ? JSONInt.stringify(options.body) : undefined
    const jwtAuthRequired = options.jwtAuthRequired
    
    let headers: Record<string, string>
    
    if (jwtAuthRequired) {
        const jwtAccessToken = await authStore.getValidAccessToken()
        headers = getAuthenticatedHeaders(jwtAccessToken)
    } else {
        headers = getPublicHeaders()
    }

    // Fastify answers 400 to a JSON content type with an empty body (e.g. a DELETE)
    if (!body) delete headers['Content-Type']

    const makeRequest = async (): Promise<Response> => {
        const promise = fetch(url, {...options, body, headers})
        const kill = new Promise((resolve) => setTimeout(resolve, timeout))
        const response = await Promise.race([promise, kill]) as Response        

        if (!response) {
            controller.abort()
            throw new AppError(Err.NETWORK_TIMEOUT, 'Timeout: API takes too long to respond.', {caller: 'fetchApi', url})
        }

        return response
    }

    let response = await makeRequest()
    
    const responseJson = await response.json() as any       

    if(responseJson && responseJson.error) {            
        const {error} = responseJson
        log.trace('[fetchApi] error responseJson', responseJson)

        if(error === Object(error)) {            
            throw new AppError(error.name || Err.NETWORK_ERROR, error.message || '', {caller: error.params?.caller || 'fetchApi', message: error.params?.message || undefined, status: response.status, url})
        } else {
            throw new AppError(Err.NETWORK_ERROR, String(error), {caller: 'fetchApi', status: response.status, url})
        }        
    }

    return responseJson    
}

// legacy headers
/*const getHeaders = () => {   
    return {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Accept-encoding': 'gzip, deflate',  
        'Authorization': `Bearer ${MINIBITS_SERVER_API_KEY}`,
        'User-Agent': `Minibits/${JS_BUNDLE_VERSION}`
    }
}*/

const getPublicHeaders = () => {   
    return {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Accept-encoding': 'gzip, deflate',
        'User-Agent': `Minibits/${JS_BUNDLE_VERSION}`        
    }
}

const getAuthenticatedHeaders = (accessToken: string): Record<string, string> => {
    return {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Accept-encoding': 'gzip, deflate',  
        'Authorization': `Bearer ${accessToken}`,
        'User-Agent': `Minibits/${JS_BUNDLE_VERSION}`
    }
}


export const MinibitsClient = {
    getAuthChallenge,
    verifyAuthChallenge,
    refreshTokens,
    logout,
    createWalletProfile,
    updateWalletProfile,
    resetWalletProfile,
    updateDeviceToken,
    recoverProfile,
    recoverAddress,   
    updateWalletAvatar,
    getWalletProfileBySeedHash,
    createDonation,
    checkDonationPaid,
    createClaim,    
    getExchangeRate,
    getRegisteredDeviceToken,
    putStandingOrder,
    getStandingOrders,
    deleteStandingOrder,
    putStandingOrderBackup,
    putStandingOrderPaused,
    getPublicHeaders,
    fetchApi,
}
