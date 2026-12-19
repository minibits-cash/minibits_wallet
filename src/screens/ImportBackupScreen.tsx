import {observer} from 'mobx-react-lite'
import React, {FC, useEffect, useRef, useState} from 'react'
import {LayoutAnimation, Platform, ScrollView, TextInput, TextStyle, UIManager, View, ViewStyle, TextInputInstance} from 'react-native'
import {validateMnemonic} from '@scure/bip39'
import QuickCrypto from 'react-native-quick-crypto'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { mnemonicToSeedSync } from '@scure/bip39'
import {colors, spacing, typography, useThemeColor} from '../theme'
import {
  Icon,
  ListItem,
  Screen,
  Text,
  Card,
  Loading,
  ErrorModal,
  InfoModal,
  Button,
  Header,
  BottomModal,
} from '../components'
import AppError, { Err } from '../utils/AppError'
import { Database, KeyChain, log } from '../services'
import { StandingOrderService } from '../services/standingOrders/standingOrderService'
import Clipboard from '@react-native-clipboard/clipboard'
import { useStores } from '../models'
import {MnemonicInput} from './Recovery/MnemonicInput'
import { AddressNotRecovered } from './Recovery/AddressNotRecovered'
import { MINIBITS_MINT_URL } from '@env'
import { delay } from '../utils/utils'
import { verticalScale } from '@gocodingnow/rn-size-matters'
import { translate } from '../i18n'
import { MintsStoreSnapshot } from '../models/MintsStore'
import { CounterSeed } from '../services/db'
import { ContactsStoreSnapshot } from '../models/ContactsStore'
import { Mint as CashuMint, GetKeysResponse } from '@cashu/cashu-ts'
import { StaticScreenProps, useNavigation } from '@react-navigation/native'
import { Proof } from '../models/Proof'
import { decodeBackup } from '../services/backup/backupCodec'
import { groupImportedProofs } from '../services/backup/importSummary'
import { TransactionStatus, TransactionType } from '../models/Transaction'
import { ResultModalInfo } from './Wallet/ResultModalInfo'

type Props = StaticScreenProps<undefined>

export const ImportBackupScreen = observer(function ImportBackupScreen({ route }: Props) {
    const navigation = useNavigation()
    const {
        mintsStore, 
        proofsStore, 
        contactsStore, 
        walletProfileStore, 
        walletStore,
        transactionsStore,
        authStore
    } = useStores()
    
    const mnemonicInputRef = useRef<TextInputInstance>(null)
    const backupInputRef = useRef<TextInputInstance>(null)
    const seedRef = useRef<Uint8Array | null>(null)
    const seedHashRef = useRef<string | null>(null)
    
    const [info, setInfo] = useState('')        
    const [mnemonic, setMnemonic] = useState<string>('')    
    const [isValidMnemonic, setIsValidMnemonic] = useState(false)      
    const [backup, setBackup] = useState<string>('')
    const [isValidBackup, setIsValidBackup] = useState(false)    
    const [walletSnapshot, setWalletSnapshot] = useState<{
      proofsStore: {proofs: Proof[], pendingByMintSecrets: string[]},
      mintsStore: MintsStoreSnapshot,
      contactsStore: ContactsStoreSnapshot,      
    } | undefined>(undefined) // type tbd
    const [isLoading, setIsLoading] = useState(false)    
    const [error, setError] = useState<AppError | undefined>()        
    const [statusMessage, setStatusMessage] = useState<string>()
    const [isAddressNotRecovered, setIsAddressNotRecovered] = useState(false)
    const [isConfirmModalVisible, setIsConfirmModalVisible] = useState(false)


    const onBack = () => {
        navigation.goBack()
    }

    
    const onConfirmMnemonic = async function (cleanedMnemonic: string) {
      try {
          if(!cleanedMnemonic) {
              throw new AppError(Err.VALIDATION_ERROR, translate('backupMissingMnemonicError'))
          }

          LayoutAnimation.easeInEaseOut()            

          if (!validateMnemonic(cleanedMnemonic, wordlist)) {
              throw new AppError(Err.VALIDATION_ERROR, translate("recoveryInvalidMnemonicError"))
          }

          setIsValidMnemonic(true)
          
          const binarySeed = mnemonicToSeedSync(cleanedMnemonic)            

          const seedHash = QuickCrypto.createHash('sha256')
          .update(binarySeed)
          .digest('hex')

          seedRef.current = binarySeed
          seedHashRef.current = seedHash            
          
      } catch (e: any) {
          handleError(e)
      }
  }

    
    const onPasteBackup = async function () {
        try {
            setStatusMessage(translate('importBackupInserting'))
            setIsLoading(true)
            const maybeBackup = await Clipboard.getString()

            if(!maybeBackup) {
                throw new AppError(Err.VALIDATION_ERROR, translate('importBackupMissingClipboard'))
            }

            const cleaned = maybeBackup.trim()
            
            setBackup(cleaned)
            setStatusMessage('')
            setIsLoading(false)
        } catch (e: any) {
            handleError(e)
        }
    }

    
    /**
     * Decode the pasted backup, whichever format it is in.
     *
     * The seed does the decrypting, and this is why the screen asks for the
     * mnemonic FIRST: by the time a backup can be pasted at all, seedRef holds the
     * seed those words derive — the same value the export encrypted with. Older
     * plaintext backups ignore it and still restore. See services/backup for the
     * envelope itself; every message it raises is already written for the user, so
     * they are shown as they are rather than wrapped in another prefix.
     */
    const getWalletSnapshot = function () {
      const snapshot = decodeBackup(backup, seedRef.current!) as {
          proofsStore: {proofs: Proof[], pendingByMintSecrets: string[]},
          mintsStore: MintsStoreSnapshot,
          contactsStore: ContactsStoreSnapshot,
      }

      if(!snapshot?.proofsStore || !snapshot?.mintsStore || !snapshot?.contactsStore) {
        throw new AppError(Err.VALIDATION_ERROR, translate('importBackupNotAWalletBackup'))
      }

      return snapshot
    }


    const onConfirmBackup = async function () {
      try {
          // seedRef, not just seedHashRef: an encrypted backup cannot be opened
          // without the seed itself.
          if(!backup || !seedRef.current) {
            throw new AppError(Err.VALIDATION_ERROR, translate('importBackupMissingBackupOrSeed'))
          }

          LayoutAnimation.easeInEaseOut()    

          const snapshot = getWalletSnapshot() // throws

          setWalletSnapshot(snapshot)
          setIsValidBackup(true)          
      } catch (e: any) {
        handleError(e)
      }
    }

    
    const toggleConfirmModal = () =>
        setIsConfirmModalVisible(previousState => !previousState)


    const onConfirmImport = function () {
        setIsConfirmModalVisible(false)
        importWallet()
    }


    /**
     * What the import is about to do that cannot be undone.
     *
     * Mints and contacts are merged, so nothing already in this wallet is lost —
     * the seed is the exception, and it is the whole reason this modal exists. The
     * ecash clause is conditional because it is noise on the flow that brings most
     * people here: a fresh install with nothing in it yet.
     */
    const confirmMessage = function () {
        const holdsEcash = proofsStore.proofsCount > 0 || proofsStore.pendingProofsCount > 0

        return [
            translate('importBackupConfirmSeed'),
            holdsEcash ? translate('importBackupConfirmEcash') : undefined,
            translate('importBackupConfirmMerge'),
        ]
            .filter(Boolean)
            .join('\n\n')
    }


    /**
     * Write one COMPLETED RECEIVE_IMPORT transaction per (mint, unit) restored.
     *
     * Without it the balance jumps and the history cannot explain it — every total
     * after an import would be unaccountable. Only what was actually ADDED counts:
     * proofs the wallet already held are not ecash the import brought.
     *
     * There is deliberately NO failure path. The status is always COMPLETED,
     * because the proofs are already in hand and nothing at the mint can refuse
     * them; and if writing the history fails, that is logged and the import
     * carries on — the ecash is restored either way, and an ERROR transaction
     * would claim a loss that did not happen.
     */
    const addImportTransactions = async function (importedProofs: Proof[]) {
      try {
        for (const group of groupImportedProofs(importedProofs)) {
          const transactionData = [{
            status: TransactionStatus.COMPLETED,
            importedAmount: group.amount,
            importedProofsCount: group.proofs.length,
            mintUrl: group.mintUrl,
            unit: group.unit,
            createdAt: new Date(),
          }]

          const transaction = await transactionsStore.addTransaction({
            type: TransactionType.RECEIVE_IMPORT,
            amount: group.amount,
            fee: 0,
            unit: group.unit,
            data: JSON.stringify(transactionData),
            mint: group.mintUrl,
            status: TransactionStatus.COMPLETED,
            // The unit total once everything the import brought is in — the same
            // reading every other flow records here.
            balanceAfter: proofsStore.getUnitBalance(group.unit)?.unitBalance,
          })

          for (const proof of group.proofs) {
            proof.setTransactionId(transaction.id)
          }

          log.info('[addImportTransactions]', 'Recorded imported ecash', {
            transactionId: transaction.id,
            mintUrl: group.mintUrl,
            unit: group.unit,
            amount: group.amount,
          })
        }
      } catch (e: any) {
        // Never fatal: the ecash is restored whether or not its history is.
        log.error('[addImportTransactions]', 'Could not record the imported ecash in the history', {
          error: e?.message,
        })
      }
    }


    const importWallet = async function () {
      try {
        if(!walletSnapshot) {
          throw new AppError(Err.VALIDATION_ERROR, translate('importBackupMissingSnapshot'))
        }

        setStatusMessage(translate("recovery_starting"))
        setIsLoading(true)        
      
        // import wallet snapshot into the state        
        // const rootStore = rootStoreInstance

        // Hydrate mint keys back into the backup, which carries none: they are the
        // bulk of the payload and the mint serves them.
        //
        // BEST EFFORT, per mint. A mint that has died, moved, or is simply offline
        // right now used to throw here and abort the entire import — nothing was
        // restored, and the user could never get their other mints back. Keys are
        // not needed to restore a mint: the keyset metadata comes from the backup,
        // hydrateMintsFromDatabase tolerates a keyset whose keys were never
        // fetched, and the wallet re-fetches them on first use.
        for (const mint of walletSnapshot.mintsStore.mints) {
          try {
            const cashuMint = new CashuMint(mint.mintUrl)
            const keysResult: GetKeysResponse = await cashuMint.getKeys()
            const {keysets: keys} = keysResult

            for(const key of keys) {
              if(!key.unit) {
                  key.unit = 'sat'
              }

              log.trace('[importWallet] Hydrating keys for', {keysetId: key.id})
              mint.keys.push(key)
            }
          } catch (e: any) {
            log.warn('[importWallet]', 'Could not fetch keys, importing the mint without them', {
              mintUrl: mint.mintUrl,
              error: e?.message,
            })
          }
        }

        // Mints FIRST, because the proofs have to follow them. The backup is folded
        // into whatever this wallet already holds rather than replacing it — a mint
        // is recognised by its keysets, so the same mint reached at a different url
        // is merged rather than duplicated, and a mint only this device has keeps
        // its ecash spendable. See MintsStore.mergeFromBackup.
        const urlByBackupUrl = mintsStore.mergeFromBackup(walletSnapshot.mintsStore)

        // A merged mint keeps the url THIS wallet reaches it at, so a proof arriving
        // under the backup's url has to be repointed: `proofs.mintUrl` is a
        // denormalized copy of the locator, and a proof whose url matches no mint
        // belongs to no mint — it counts toward the balance and cannot be spent.
        // Cheap to do here, while these are still plain objects from the JSON; once
        // they are rows, moving them means a transaction (see mintsRepo.updateMintUrl).
        for (const proof of walletSnapshot.proofsStore.proofs) {
          const resolvedUrl = urlByBackupUrl.get(proof.mintUrl)

          if (resolvedUrl && resolvedUrl !== proof.mintUrl) {
            log.trace('[importWallet] Repointing an imported proof', {
              from: proof.mintUrl,
              to: resolvedUrl,
            })
            proof.mintUrl = resolvedUrl
          }
        }

        const importedProofs = proofsStore.importProofs(walletSnapshot.proofsStore.proofs)
        proofsStore.importPendingByMintSecrets(walletSnapshot.proofsStore.pendingByMintSecrets)
        // Merged, not applied: an applySnapshot here used to discard every contact
        // added on this device, and a contact list has no second copy anywhere.
        contactsStore.mergeFromBackup(walletSnapshot.contactsStore)

        // The backup carries real derivation counters in its raw MST snapshot.
        // `counter` is VOLATILE in the model (mastered in SQLite), so the merge
        // above does NOT load it — read the values straight from
        // the backup snapshot, seed SQLite (monotonic, never lowers), then
        // hydrate the in-memory cache from the authority. Seeding 0 from the
        // live (just-reset) model would risk blinded-secret reuse on restore.
        const counterSeeds: CounterSeed[] = []
        for (const mint of walletSnapshot.mintsStore?.mints ?? []) {
          for (const pc of mint?.proofsCounters ?? []) {
            // `counter` is no longer on the typed snapshot (it's volatile); the
            // backup JSON still carries it, so read it off the raw value.
            const counter = (pc as any).counter
            if (pc?.keyset && typeof counter === 'number' && counter > 0) {
              counterSeeds.push({keysetId: pc.keyset, unit: pc.unit, counter})
            }
          }
        }
        if (counterSeeds.length > 0) {
          Database.seedCounters(counterSeeds)
        }
        mintsStore.hydrateCountersFromDatabase()

        log.trace('After import and mint keys hydration', {mintsStore})

        // Record the restored ecash in the history, BEFORE the proofs are written:
        // each one is then stamped with the id of the transaction that accounts for
        // it, so an imported proof references a transaction that exists in THIS
        // wallet rather than one left behind on the other device.
        await addImportTransactions(importedProofs)

        // import proofs into the db
        if(proofsStore.proofsCount > 0) {
          Database.addOrUpdateProofs(proofsStore.allProofs, 'UNSPENT')
        }

        if(proofsStore.pendingProofsCount > 0) {
          Database.addOrUpdateProofs(proofsStore.allPendingProofs, 'PENDING')
        }

        if(!mintsStore.mintExists(MINIBITS_MINT_URL)) {
          await mintsStore.addMint(MINIBITS_MINT_URL)            
        }      
        
        await onCompleteAddress()

      } catch (e: any) {
        handleError(e)
      }               
    }

    
    const onCompleteAddress = async () => {
        try {
          if(!seedHashRef.current || !seedRef.current) {
            throw new AppError(Err.VALIDATION_ERROR, translate('backupMissingMnemonicOrSeedError'))
          }
          // Derive Nostr keys from the recovered mnemonic and keep provided seed
          setIsLoading(true)
          setStatusMessage(translate("recovery_recoveringAddress"))

          const keys = await walletStore.getCachedWalletKeys()

          // Derive Nostr keypair from the recovered mnemonic (NIP-06)
          const nostrKeys = KeyChain.deriveNostrKeyPair(mnemonic)

          // Set seed to the provided one
          const seed = {
            seed: Buffer.from(seedRef.current).toString('base64'),
            seedHash: seedHashRef.current,
            mnemonic
          }

          // In case there is a profile linked to provided seedHash,
          // it's address, avatar and seed is recovered to the current profile.
          // Pass newPubkey so server rotates the profile to the derived pubkey.
          try {
              await walletProfileStore.recover(
                  seedHashRef.current,
                  nostrKeys
              )
          } catch (e: any) {
              if(e.name !== Err.PROFILE_KEY_MISMATCH) throw e

              // Server profile stays on the current key, so must the wallet: finish without
              // the address and keep current seed, keys and tokens.
              walletStore.resetWallets() // drops instances holding the provided seed

              if(!mintsStore.mintExists(MINIBITS_MINT_URL)) {
                  await mintsStore.addMint(MINIBITS_MINT_URL)
              }

              setStatusMessage('')
              setIsLoading(false)
              setIsAddressNotRecovered(true) // swaps the ecash to the current seed, then goes to the wallet
              return
          }

          // Update both seed and Nostr keys to derived values
          const keysCopy = { ...keys }
          keysCopy.SEED = seed
          keysCopy.NOSTR = nostrKeys

          await KeyChain.saveWalletKeys(keysCopy)
          walletStore.cleanCachedWalletKeys()
          // The cached CashuWallet instances hold the OLD bip39 seed. Dropping the
          // keychain cache alone does not reach them, so anything already built in
          // this session would keep deriving from the seed the import just
          // replaced — against the imported counters, producing ecash the restored
          // mnemonic cannot recover.
          walletStore.resetWallets()

          // Re-authenticate with new derived keys to get fresh JWT tokens
          await authStore.clearTokens()
          await authStore.enrollDevice(nostrKeys)

          // Standing orders that came with the profile: restore those with a readable backup
          await StandingOrderService.afterProfileMoved(mnemonic)

          if(!mintsStore.mintExists(MINIBITS_MINT_URL)) {
              await mintsStore.addMint(MINIBITS_MINT_URL)
          }

          setStatusMessage(translate('recovery_completed'))

          // go directly to the wallet (profile has been rehydrated from the one with the seed)
          //@ts-ignore
          navigation.navigate('Tabs')
          await delay(1000)
          setStatusMessage('')
          setIsLoading(false)
      } catch (e: any) {
          handleError(e)
      }
    }

    const handleError = function (e: AppError): void {
        setIsLoading(false)
        setError(e)
    }
    
    const headerBg = useThemeColor('header')
    const numIconColor = useThemeColor('textDim')
    const textHint = useThemeColor('textDim')
    const inputText = useThemeColor('text')
    const inputBg = useThemeColor('background')
    const loadingBg = useThemeColor('background')
    const headerTitle = useThemeColor('headerTitle')
    const placeholderTextColor = useThemeColor('textDim')

    return (
      <Screen contentContainerStyle={$screen} preset="fixed">
        <Header                
            leftIcon='faArrowLeft'
            onLeftPress={() => onBack()}                            
        /> 
        <View style={[$headerContainer, {backgroundColor: headerBg}]}>            
            <Text 
              preset="heading" 
              tx="importBackupTitle" 
              style={{color: headerTitle, textAlign: 'center'}}               
            />
        </View>
        <ScrollView style={$contentContainer}>            
            <MnemonicInput   
                ref={mnemonicInputRef}             
                mnemonic={mnemonic}
                isValidMnemonic={isValidMnemonic}
                setMnemonic={setMnemonic}
                onConfirm={onConfirmMnemonic}
                onError={handleError}
            />
            {isValidMnemonic && !isValidBackup && (
                <Card
                    style={$card}
                    ContentComponent={
                        <ListItem
                            tx="importBackupInsertWalletBackup"
                            subTx="importBackupPasteHint"
                            LeftComponent={<View style={[$numIcon, {backgroundColor: numIconColor}]}><Text text='2'/></View>}                  
                            style={$item}                            
                        /> 
                    }
                    FooterComponent={
                        <>
                        <TextInput
                            ref={backupInputRef}
                            onChangeText={(backup: string) => setBackup(backup)}
                            value={backup}
                            numberOfLines={3}
                            multiline={true}
                            autoCapitalize='none'
                            keyboardType='default'                            
                            placeholder={translate('importBackupPastePlaceholder')}
                            placeholderTextColor={placeholderTextColor}
                            selectTextOnFocus={true}                    
                            style={[$backupInput, {backgroundColor: inputBg, flexWrap: 'wrap', color: inputText}]}
                        />
                        <View style={$buttonContainer}>
                            {backup ? (
                                <Button
                                    onPress={onConfirmBackup}
                                    tx='commonConfirm'                        
                                />
                            ) : (
                                <Button
                                    onPress={onPasteBackup}
                                    tx='commonPaste'                        
                                />
                            )
                        }                    
                        </View>
                        </>
                    }           
                />
            )}
            {isValidMnemonic && isValidBackup && (
                <Card
                    style={$card}
                    ContentComponent={
                        <ListItem
                            tx="importBackupWalletBackup"
                            subText={`${backup.slice(0, 50)}...`}
                            subTextStyle={{fontFamily: typography.code?.normal}}
                            LeftComponent={<View style={[$numIcon, {backgroundColor: numIconColor}]}><Text text='2'/></View>}                  
                            style={$item}                            
                        /> 
                    }        
                />
            )}
            {isValidMnemonic && isValidBackup && (
              <Card
                style={$card}
                ContentComponent={
                    <ListItem
                        tx="importBackupProfileRecoveryTitle"
                        subTx="importBackupProfileRecoveryDesc"
                        LeftComponent={<View style={[$numIcon, {backgroundColor: numIconColor}]}><Text text={'3'}/></View>}
                        style={$item}                            
                    /> 
                  }        
              />
            )}
        </ScrollView>
        {isValidMnemonic && (
        <View style={$bottomContainer}>
            <View style={$buttonContainer}>                
                  <>
                    {isValidBackup && (
                      <Button                        
                        tx="importBackupImportWallet"
                        LeftAccessory={() => (
                          <Icon
                              icon='faDownload'                            
                              size={spacing.medium}                  
                          />
                        )}
                        onPress={toggleConfirmModal}                                               
                      />
                    )}
                  </>                
            </View>            
        </View>    
        )}           
        <BottomModal
            isVisible={isConfirmModalVisible}
            ContentComponent={
                <>
                    <ResultModalInfo
                        icon='faTriangleExclamation'
                        iconColor={colors.palette.accent300}
                        title={translate('importBackupConfirmTitle')}
                        message={confirmMessage()}
                    />
                    <View style={$buttonContainer}>
                        <Button
                            tx="importBackupImportWallet"
                            onPress={onConfirmImport}
                            style={{marginRight: spacing.small}}
                        />
                        <Button
                            preset='secondary'
                            tx='commonCancel'
                            onPress={toggleConfirmModal}
                        />
                    </View>
                </>
            }
            onBackButtonPress={toggleConfirmModal}
            onBackdropPress={toggleConfirmModal}
        />
        {isAddressNotRecovered && <AddressNotRecovered />}
        {error && <ErrorModal error={error} />}
        {info && <InfoModal message={info} />}
        {isLoading && <Loading statusMessage={statusMessage} textStyle={{color: 'white'}} style={{backgroundColor: headerBg, opacity: 1}}/>}    
      </Screen>
    )
  
})

const $screen: ViewStyle = {flex: 1}

const $headerContainer: TextStyle = {
  alignItems: 'center',
  paddingBottom: spacing.medium,
  height: spacing.screenHeight * 0.15,
}

const $contentContainer: TextStyle = {
    flex: 1,
    marginTop: -spacing.extraLarge * 1.5,
    padding: spacing.extraSmall,  
}

const $bottomContainer: ViewStyle = {
    marginBottom: spacing.extraLarge   
}

const $indexContainer: TextStyle = {
    padding: spacing.small,
    alignItems: 'center',
}

const $card: ViewStyle = {
  marginBottom: spacing.small,
}

const $numIcon: ViewStyle = {
    width: 30, 
    height: 30, 
    borderRadius: 15, 
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: spacing.medium
}

const $backupInput: TextStyle = {
    //flex: 1,    
    borderRadius: spacing.small,    
    fontSize: 16,
    fontFamily: typography.code?.normal,
    padding: spacing.small,
    maxHeight: verticalScale(120),
    alignSelf: 'stretch',
    textAlignVertical: 'top',
}

const $buttonContainer: ViewStyle = {
    flexDirection: 'row',
    alignSelf: 'center',
    marginTop: spacing.small,
}

const $noteInput: TextStyle = {
    flex: 1,
    margin: spacing.small,
    borderRadius: spacing.extraSmall,
    fontSize: 16,
    padding: spacing.small,
    alignSelf: 'stretch',
    textAlignVertical: 'top',
}

const $bottomModal: ViewStyle = {
  flex: 1,
  alignItems: 'center',
  paddingVertical: spacing.large,
  paddingHorizontal: spacing.small,
}

const $item: ViewStyle = {
  paddingHorizontal: spacing.small,
  paddingLeft: 0,
}

const $rightContainer: ViewStyle = {
  // padding: spacing.extraSmall,
  alignSelf: 'center',
  //marginLeft: spacing.small,
}
