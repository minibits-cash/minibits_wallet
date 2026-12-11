import { MINIBITS_NIP05_DOMAIN } from '@env'
import { KeyChain, MinibitsClient, log } from '../services'
import { translate } from '../i18n'
import AppError, { Err } from './AppError'
import type { RootStore } from '../models'
import type { WalletProfileRecord } from '../models/WalletProfileStore'

/**
 * Moves a wallet using own Nostr keys back to its default Minibits address and the NIP-06 keys
 * derived from its seed. Local keys and tokens change only after the server accepted the reset,
 * otherwise the wallet would log in with a key the server does not know.
 */
export const resetOwnProfile = async function (
    {walletProfileStore, walletStore, authStore}: Pick<RootStore, 'walletProfileStore' | 'walletStore' | 'authStore'>
): Promise<void> {
    const keys = await walletStore.getCachedWalletKeys()

    if (!keys?.SEED?.mnemonic) {
        throw new AppError(Err.NOTFOUND_ERROR, 'Wallet keys or mnemonic not available', {caller: 'resetOwnProfile'})
    }

    const derivedKeys = KeyChain.deriveNostrKeyPair(keys.SEED.mnemonic)

    try {
        await walletProfileStore.reset(derivedKeys)
    } catch (e: any) {
        if (e.name === Err.ADDRESS_TAKEN) {
            throw new AppError(Err.ADDRESS_TAKEN, translate('resetOwnProfileAddressTaken'), {caller: 'resetOwnProfile', status: e.params?.status})
        }

        // 404: an earlier reset succeeded but its response was lost, server no longer knows our current key
        if (e.name !== Err.ALREADY_MINIBITS_PROFILE && e.params?.status !== 404) throw e

        const record: WalletProfileRecord | undefined =
            await MinibitsClient.getWalletProfileBySeedHash(keys.SEED.seedHash).catch(() => undefined)

        // never adopt a profile we hold no key for
        if (
            !record?.nip05.endsWith(MINIBITS_NIP05_DOMAIN) ||
            (record.pubkey !== keys.NOSTR.publicKey && record.pubkey !== derivedKeys.publicKey)
        ) throw e

        log.info('[resetOwnProfile] Already a Minibits profile', {nip05: record.nip05})
        await walletProfileStore.hydrate(record)

        if (record.pubkey !== derivedKeys.publicKey) return
    }

    await KeyChain.saveWalletKeys({...keys, NOSTR: derivedKeys})
    walletStore.cleanCachedWalletKeys()

    await authStore.clearTokens()
    await authStore.enrollDevice(derivedKeys)

    walletProfileStore.publishToRelays() // hydrate skipped it, derived keys were not saved yet
}
