import {Instance, SnapshotOut, types, flow} from 'mobx-state-tree'
import { Metadata } from 'nostr-tools/kinds'
import {KeyChain, MinibitsClient, NostrClient, NostrKeyPair, NostrUnsignedEvent} from '../services'
import {log} from '../services/logService'
import { Err } from '../utils/AppError'
import { MINIBITS_NIP05_DOMAIN } from '@env'
import { getRandomUsername } from '../utils/usernames'
import type { AvatarSelection } from '../utils/avatar'
import { getRootStore } from './helpers/getRootStore'
import { proveKeyControl } from './AuthStore'
import type { NewPubkeyProof } from '../services/minibitsService'

// Server requires a fresh single-use challenge signed by newPubkey. On 401 (challenge
// expired/used) retry once with a new challenge, then let the error surface.
const withNewPubkeyProof = async function <T>(newKeys: NostrKeyPair, request: (proof: NewPubkeyProof) => Promise<T>): Promise<T> {
    try {
        return await request(await proveKeyControl(newKeys))
    } catch (e: any) {
        if (e.params?.status !== 401) throw e
        log.warn('[withNewPubkeyProof] New pubkey proof rejected, retrying once', {newPubkey: newKeys.publicKey})
        return await request(await proveKeyControl(newKeys))
    }
}


export type WalletProfile = {    
    pubkey: string
    walletId: string   
    name: string
    nip05: string
    picture: string
    lud16?: string | null    
    device?: string | null    
    isOwnProfile: boolean    
}

export type WalletProfileRecord = {  
    id: number  
    pubkey: string    
    walletId: string
    name: string
    nip05: string
    lud16?: string | null  
    device?: string | null
    avatar: string
    createdAt: string    
}

export const WalletProfileStoreModel = types
    .model('WalletProfileStore', {        
        pubkey: types.optional(types.string, ''),
        walletId: types.optional(types.string, ''),
        name: types.optional(types.string, ''),
        nip05: types.optional(types.string, ''),        
        picture: types.optional(types.string, ''),
        lud16: types.maybe(types.maybeNull(types.string)),
        device: types.maybe(types.maybeNull(types.string)),        
        isOwnProfile: types.optional(types.boolean, false), // legacy, own nostr keys import was removed
        avatarSelection: types.maybe(types.frozen<AvatarSelection>()), // traits of the last saved custom avatar, reloaded by the editor
    })
    .actions(self => ({  
        publishToRelays: flow(function* publishToRelays() {
            if(self.isOwnProfile) {
                // would overwrite user's real kind-0 with only the few fields the wallet knows
                log.debug('[publishToRelays] Skipping, wallet uses own Nostr keys.')
                return
            }

            try {
                const hasKeys = yield KeyChain.hasWalletKeys()
                
                if(!hasKeys) {
                    log.debug('[publishToRelays] Profile will not be published to relays, wallet keys not yet available.')
                    return
                }

                const {pubkey, name, picture, nip05, lud16} = self

                // announce to minibits relay + default public relays with replaceable event           
                const profileEvent: NostrUnsignedEvent = {
                    kind: Metadata,
                    pubkey,
                    tags: [],                        
                    content: JSON.stringify({
                        name,                            
                        picture,
                        nip05,
                        lud16,                       
                    }),
                    created_at: Math.floor(Date.now() / 1000)                              
                }

                const rootStore = getRootStore(self)
                const {relaysStore} = rootStore                
                
                // new wallet profile has not yet the relays
                relaysStore.ensureRelays()

                const relaysToPublish: string[]  = relaysStore.allUrls
                const keys: NostrKeyPair = (yield KeyChain.getWalletKeys()).NOSTR

                // While keys are being rotated, the old key must not sign (and overwrite its kind-0 with) the new profile.
                if(keys.publicKey !== pubkey) {
                    log.debug('[publishToRelays] Skipping, wallet keys do not match the profile yet.')
                    return
                }

                log.debug('[publishToRelays]', 'Publish profile to relays', {profileEvent, relaysToPublish})

                const publishedEvent: Event | undefined = yield NostrClient.publish(
                    profileEvent,
                    relaysToPublish,
                    keys
                )
                
                return publishedEvent
                
            } catch (e: any) {     
                // on profile creation / recovery this fails at first as nostr keys are not yet saved  
                log.warn(e.name, e.message)
                return false         
                // silent
            }                    
        })        
    }))
    .actions(self => ({        
        hydrate: flow(function* hydrate(profileRecord: WalletProfileRecord) {
            const {name, nip05, lud16, avatar, pubkey, walletId} = profileRecord
            
            self.name = name // default name is set on server side, equals walletId
            self.nip05 = nip05 // default is name@minibits.cash set on server side
            self.lud16 = lud16 // equals to nip05 for all @minibits.cash addresses, set on server side
            // Server is the authority, local state can be stale after a reinstall or a backup import.
            self.isOwnProfile = !nip05.endsWith(MINIBITS_NIP05_DOMAIN)
            // Own nostr profile keeps its own picture locally, the server only stores minibits avatars.
            if(!self.isOwnProfile) {
                self.picture = avatar // default picture is set on server side
            }
            self.avatarSelection = undefined // picture came from the server, saved traits no longer describe it
            self.pubkey = pubkey                
            self.walletId = walletId

            self.publishToRelays()
        })
    }))   
    .actions(self => ({  
        create: flow(function* create(walletId: string, seedHash: string) {
       
            let profileRecord: WalletProfileRecord            

            log.trace('[create]', {seedHash, walletId})

            try {
                // Use retrieved jwt token to authenticate and creates new profile. If all params equal existing one, it is returned
                profileRecord = yield MinibitsClient.createWalletProfile(walletId, seedHash)                
                self.hydrate(profileRecord)
            
                log.info('[create] ', 'Wallet profile saved in WalletProfileStore', {self})
                return self 
            } catch (e: any) {
                // Unlikely we might hit the same walletId so we retry with another one
                if(e.name.includes(Err.ALREADY_EXISTS_ERROR)) {
                    // recreate walletId + default name
                    const name = getRandomUsername()
                    // attempt to create new unique profile again                    
                    profileRecord = yield MinibitsClient.createWalletProfile(name, seedHash) 
                    
                    log.error('[create] ', 'Profile reset executed to resolve duplicate walletId on the server.', {caller: 'create', walletId, newWalletId: name})
                    self.hydrate(profileRecord)

                    return self
                }
                throw e
            }          
        }),     
        updateName: flow(function* updateName(name: string) {

            let profileRecord: WalletProfileRecord = yield MinibitsClient.updateWalletProfile(
                {                    
                    name,      
                }
            )           
                           
            self.hydrate(profileRecord)
            
            log.debug('[updateName] ', 'Wallet name updated in the WalletProfileStore', {self})
            return self         
        }),
        updateAvatar: flow(function* updateAvatar(avatar: AvatarSelection) {

            let profileRecord: WalletProfileRecord = yield MinibitsClient.updateWalletAvatar(avatar)

            self.picture = profileRecord.avatar + '?r=' + Math.floor(Math.random() * 100) // force refresh as image URL stays the same
            self.avatarSelection = avatar

            const publishedEvent = yield self.publishToRelays()
            
            log.debug('[updateAvatar] ', 'Wallet picture updated in the WalletProfileStore', {self, publishedEvent})
            return self         
        }),
        reset: flow(function* reset(newKeys: NostrKeyPair) {

            let profileRecord: WalletProfileRecord = yield withNewPubkeyProof(newKeys, proof =>
                MinibitsClient.resetWalletProfile(newKeys.publicKey, proof)
            )

            self.hydrate(profileRecord) // clears isOwnProfile

            log.info('[reset] ', 'Wallet profile reset to Minibits address', {nip05: self.nip05})
            return self
        }),
        recover: flow(function* recover(seedHash: string, newKeys: NostrKeyPair) {

            let profileRecord: WalletProfileRecord = yield withNewPubkeyProof(newKeys, proof =>
                MinibitsClient.recoverProfile(seedHash, newKeys.publicKey, proof)
            )

            self.hydrate(profileRecord)

            log.info('[recover] ', 'Wallet profile recovered in WalletProfileStore', {self, newPubkey: newKeys.publicKey})
            return self
        }),
        recoverAddress: flow(function* recoverAddress(seedHash: string, seedKeys: NostrKeyPair) {

            let profileRecord: WalletProfileRecord = yield withNewPubkeyProof(seedKeys, proof =>
                MinibitsClient.recoverAddress(seedHash, seedKeys.publicKey, proof)
            )

            self.hydrate(profileRecord)

            log.info('[recoverAddress] ', 'Wallet address recovered in WalletProfileStore', {self})
            return self
        }),
        setDevice: flow(function* setDevice(device: string) {  
            try {
                if(!self.pubkey) {
                    // skip call for new installs without a profile
                    return
                }

                yield MinibitsClient.updateDeviceToken(device) 
                self.device = device          
            } catch (e: any) {
                log.error('[setDevice] ', e.message)
            }
        })
    }))
    .views(self => ({        
        get npub() {
            return NostrClient.getNpubkey(self.pubkey)
        },
    }))
    
    export interface WalletProfileStore
    extends Instance<typeof WalletProfileStoreModel> {}
    export interface WalletProfileStoreSnapshot
    extends SnapshotOut<typeof WalletProfileStoreModel> {}
