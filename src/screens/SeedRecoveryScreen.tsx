import {observer} from 'mobx-react-lite'
import React, {FC, useEffect, useRef, useState} from 'react'
import {FlatList, LayoutAnimation, Platform, Pressable, ScrollView, Switch, TextInput, TextStyle, UIManager, View, ViewStyle, TextInputInstance} from 'react-native'
import {validateMnemonic} from '@scure/bip39'
import QuickCrypto from 'react-native-quick-crypto'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import {colors, spacing, useThemeColor} from '../theme'
import {
  Icon,
  ListItem,
  Screen,
  Text,
  Card,
  Loading,
  ErrorModal,
  InfoModal,
  BottomModal,
  Button,
  $sizeStyles,
  Header,
} from '../components'
import AppError, { Err } from '../utils/AppError'
import { KeyChain, log } from '../services'
import { StandingOrderService } from '../services/standingOrders/standingOrderService'
import { useStores } from '../models'
import { MintListItem } from './Mints/MintListItem'
import { Mint } from '../models/Mint'
import { MintKeyset } from '@cashu/cashu-ts'
import { CashuUtils, CashuProof } from '../services/cashu/cashuUtils'
import { Proof } from '../models/Proof'
import { Transaction, TransactionData, TransactionStatus, TransactionType } from '../models/Transaction'
import { ResultModalInfo } from './Wallet/ResultModalInfo'
import { mnemonicToSeedSync } from '@scure/bip39'
import { MINIBITS_MINT_URL } from '@env'
import { delay } from '../utils/utils'
import { getSnapshot } from 'mobx-state-tree'
import { scale } from '@gocodingnow/rn-size-matters'
import { WalletUtils } from '../services/wallet/utils'
import { MintUnit, formatCurrency, getCurrency } from '../services/wallet/currency'
import { translate } from '../i18n'
import { MnemonicInput } from './Recovery/MnemonicInput'
import { AddressNotRecovered } from './Recovery/AddressNotRecovered'
import { StaticScreenProps, useNavigation } from '@react-navigation/native'

const RESTORE_INDEX_INTERVAL = 50

type Props = StaticScreenProps<undefined>

export const SeedRecoveryScreen = observer(function SeedRecoveryScreen({ route }: Props) {
    const navigation = useNavigation()
    const {
        mintsStore, 
        proofsStore, 
        userSettingsStore, 
        transactionsStore, 
        walletProfileStore, 
        walletStore,
        authStore
    } = useStores()
    
    const mnemonicInputRef = useRef<TextInputInstance>(null)
    const indexInputRef = useRef<TextInputInstance>(null)
    const seedRef = useRef<Uint8Array | null>(null)
    const seedHashRef = useRef<string | null>(null)

    const [info, setInfo] = useState('')    
    const [mnemonic, setMnemonic] = useState<string>('')            
    const [isValidMnemonic, setIsValidMnemonic] = useState(false)         
    const [selectedMintUrl, setSelectedMintUrl] = useState<string | undefined>()
    const [selectedKeyset, setSelectedKeyset] = useState<MintKeyset | undefined>()
    const [selectedMintKeysets, setSelectedMintKeysets] = useState<MintKeyset[]>([])
    const [startIndexString, setStartIndexString] = useState<string>('0')
    const [startIndex, setStartIndex] = useState<number>(0) // start of interval of indexes of proofs to recover
    const [endIndex, setEndIndex] = useState<number>(RESTORE_INDEX_INTERVAL) // end of interval
    const [isLoading, setIsLoading] = useState(false)
    const [error, setError] = useState<AppError | undefined>()
    const [isIndexModalVisible, setIsIndexModalVisible] = useState(false)
    const [isKeysetModalVisible, setIsKeysetModalVisible] = useState(false)
    const [isRecoveryStarted, setIsRecoveryStarted] = useState(false)
    const [resultModalInfo, setResultModalInfo] = useState<{status: TransactionStatus, message: string} | undefined>()
    const [isResultModalVisible, setIsResultModalVisible] = useState(false)
    const [lastRecoveredAmount, setLastRecoveredAmount] = useState<number>(0)
    const [totalRecoveredAmount, setTotalRecoveredAmount] = useState<number>(0)
    const [statusMessage, setStatusMessage] = useState<string>()
    const [isAddressNotRecovered, setIsAddressNotRecovered] = useState(false)


    const toggleResultModal = () => {
        if(isResultModalVisible === true) {
            setResultModalInfo(undefined)
        }
        setIsResultModalVisible(previousState => !previousState)        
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

    const onBack = function (): void {
        return navigation.goBack()
    }


    const onAddMints = function (): void {
        //@ts-ignore
        return navigation.navigate('Mints', {})
    }


    const onMintSelect = async function (mint: Mint) {
        try {
            setSelectedMintUrl(mint.mintUrl)
            const allKeysets = getSnapshot(mint.keysets!)
            // cashu-ts picks it (newest keyset version, then lowest fee); we still
            // need the whole keyset here, since the screen shows its unit and id.
            const defaultKeysetId = walletStore.getOptimalKeysetId(mint, 'sat')
            const defaultKeyset = allKeysets.find(k => k.id === defaultKeysetId)

            setSelectedKeyset(defaultKeyset)
            setSelectedMintKeysets(allKeysets)
            setStartIndex(0)
            setEndIndex(RESTORE_INDEX_INTERVAL)
        } catch (e: any) {
            handleError(e)
        }
    }


    const onKeysetIdSelect = function(keyset: MintKeyset) {
        if(!selectedMintUrl) {
            setInfo(translate("recovery_selectMintFrom"))
            return
        }

        setSelectedKeyset(keyset)
        setStartIndex(0)
        setEndIndex(RESTORE_INDEX_INTERVAL)
    }

    const toggleIndexModal = () => {
        setIsIndexModalVisible(previousState => !previousState)
    }


    const toggleKeysetModal = () => {
        setIsKeysetModalVisible(previousState => !previousState)
    }


    const onResetStartIndex = function () {
        setStartIndex(parseInt(startIndexString))
        setEndIndex(parseInt(startIndexString) + RESTORE_INDEX_INTERVAL)
        toggleIndexModal()
    }

    
    const startRecovery = async function () {
        if(!selectedMintUrl) {
          setInfo(translate("recovery_selectMintFrom"))
          return
        }

        setIsRecoveryStarted(true)
        setStatusMessage(translate("recovery_starting"))
        setIsLoading(true)        
        setTimeout(() => doRecovery(), 100)        
    }

    const doRecovery = async function () {
        let recoveryError: AppError | undefined = undefined
        let recoveredAmount: number = 0
        let alreadySpentAmount: number = 0

        const transactionData: TransactionData[] = []
        let transaction: Transaction | undefined = undefined

        const pendingTransactionData: TransactionData[] = []
        let pendingTransaction: Transaction | undefined = undefined
        let recoveredMint = mintsStore.findByUrl(selectedMintUrl as string)

        // PERF: Start total recovery timing
        const perfStart = performance.now()
        log.info('[PERF] ====== RECOVERY ROUND START ======')
        log.info('[PERF] Interval:', { startIndex, endIndex, count: endIndex - startIndex })

        try {
            if(!seedHashRef.current || !seedRef.current) {
                throw new AppError(Err.VALIDATION_ERROR, 'Could not get seed')
            }

            if(!recoveredMint) {
              setInfo(translate("recovery_noMintSelected"))
              return
            }

            if(!selectedKeyset) {
              setInfo(translate("recovery_noKeysetSelected"))
              return
            }

            setStatusMessage(translate("recovery_restoringFromParam", { hostname: recoveredMint.hostname }))
            log.info('[restore]', `Restoring from ${recoveredMint.hostname}...`)

            // PERF: Time the restore call
            const restoreStart = performance.now()
            const { proofs } = await walletStore.restore(
                recoveredMint.mintUrl,
                seedRef.current,
                {
                    indexFrom: startIndex,
                    indexTo: endIndex,
                    keysetId: selectedKeyset.id as string,
                    unit: selectedKeyset.unit as MintUnit
                }
            )
            const restoreEnd = performance.now()
            log.info('[PERF] walletStore.restore() total:', { ms: (restoreEnd - restoreStart).toFixed(2), proofsFound: proofs.length })

            //log.debug('[restore]', `Restored proofs`, proofs.length)
            setStatusMessage(translate("recovery_foundProofsAmount", { amount: proofs.length }))
            
            if (proofs.length > 0) {
                // need to move counter by whole interval to avoid duplicate _B!!!
                const proofsCounter = recoveredMint.getProofsCounterByKeysetId(selectedKeyset.id)
                proofsCounter?.increaseProofsCounter(Math.abs(endIndex - startIndex))

                // PERF: Time the proof states check
                const statesStart = performance.now()
                const proofStates = await walletStore.getProofsStatesFromMint(
                    recoveredMint.mintUrl,
                    selectedKeyset.unit as MintUnit,
                    proofs as Proof[],
                )
                const statesEnd = performance.now()
                log.info('[PERF] getProofsStatesFromMint():', { ms: (statesEnd - statesStart).toFixed(2) })

                log.debug('[restore]', `Spent and pending proofs`, {spent: proofStates.SPENT.length, pending: proofStates.PENDING.length})

                setStatusMessage(translate("recovery_spentProofsAmount", { amount: proofStates.SPENT.length }))

                const spentAmount = CashuUtils.getProofsAmount(proofStates.SPENT as Proof[])
                alreadySpentAmount += spentAmount
                                
                if(proofStates.UNSPENT.length > 0) {
                    
                    setStatusMessage(translate("recovery_completing"))

                    const amount = CashuUtils.getProofsAmount(proofStates.UNSPENT)
                    recoveredAmount = amount                 
                    
                    // Let's create new draft receive transaction in database
                    transactionData.push({
                        status: TransactionStatus.PREPARED,
                        amount,
                        createdAt: new Date(),
                    })

                    const newTransaction = {
                        type: TransactionType.RECEIVE,
                        amount,
                        fee: 0,
                        unit: selectedKeyset.unit as MintUnit,
                        data: JSON.stringify(transactionData),
                        memo: 'Wallet recovery from seed',
                        mint: recoveredMint.mintUrl,
                        status: TransactionStatus.PREPARED,
                    }

                    transaction = await transactionsStore.addTransaction(newTransaction)
                    
                    recoveredAmount = amount

                    const currentSpendable = proofsStore.getUnitBalance(selectedKeyset.unit as MintUnit)?.unitBalance ?? 0
                    const balanceAfter = currentSpendable + amount

                    transactionData.push({
                        status: TransactionStatus.COMPLETED,
                        recoveredAmount,
                        createdAt: new Date(),
                    })

                    // Add recovered proofs + finalize the tx atomically (one
                    // SQLite txn, incl. the keyset counter). No inputs locked.
                    const reservation = proofsStore.reserve([], {
                        transactionId: transaction!.id,
                        mintUrl: recoveredMint.mintUrl,
                        unit: selectedKeyset.unit as MintUnit,
                        operationType: 'seed-recovery',
                        rollbackTo: 'UNSPENT',
                    })
                    proofsStore.commitReservation(reservation, {
                        newProofs: [{proofs: proofStates.UNSPENT as CashuProof[], state: 'UNSPENT', tId: transaction!.id}],
                        transactionUpdate: {
                            id: transaction!.id,
                            status: TransactionStatus.COMPLETED,
                            amount,
                            balanceAfter,
                            data: JSON.stringify(transactionData),
                        },
                    })
                }
            
                if(proofStates.PENDING.length > 0) {

                    const pendingAmount = CashuUtils.getProofsAmount(proofStates.PENDING as Proof[])
                    
                    setStatusMessage(translate("recovery_foundPendingProofsAmount", { pendingAmount }))
                    log.debug(`Found pending ecash with ${recoveredMint.hostname}...`)
                                        
                    // Let's create new draft receive transaction in database
                    pendingTransactionData.push({
                        status: TransactionStatus.PREPARED,
                        pendingAmount,
                        createdAt: new Date(),
                    })

                    const newTransaction = {
                        type: TransactionType.RECEIVE,
                        amount: pendingAmount,
                        fee: 0,
                        unit: selectedKeyset?.unit as MintUnit,
                        data: JSON.stringify(pendingTransactionData),
                        memo: 'Wallet recovery - pending',
                        mint: recoveredMint.mintUrl,
                        status: TransactionStatus.PREPARED,
                    }

                    pendingTransaction = await transactionsStore.addTransaction(newTransaction)

                    // Finally, update pending transaction
                    pendingTransactionData.push({
                        status: TransactionStatus.PENDING,
                        createdAt: new Date(),
                    })

                    // Add recovered pending proofs + finalize the tx atomically
                    // (one SQLite txn, incl. the keyset counter). No inputs locked.
                    const reservation = proofsStore.reserve([], {
                        transactionId: pendingTransaction!.id,
                        mintUrl: recoveredMint.mintUrl,
                        unit: selectedKeyset.unit as MintUnit,
                        operationType: 'seed-recovery-pending',
                        rollbackTo: 'PENDING',
                    })
                    proofsStore.commitReservation(reservation, {
                        newProofs: [{proofs: proofStates.PENDING as CashuProof[], state: 'PENDING', tId: pendingTransaction!.id}],
                        transactionUpdate: {
                            id: pendingTransaction!.id,
                            status: TransactionStatus.PENDING,
                            amount: pendingAmount,
                            data: JSON.stringify(pendingTransactionData),
                        },
                    })
                }
            }

        } catch(e: any) {

            if (selectedMintUrl) {
                e.params = {mintUrl: selectedMintUrl}
            }

            log.error('[doRecovery]', {name: e.name, message: CashuUtils.isObj(e.message) ? JSON.stringify(e.message) : e.message, params: e.params})

            recoveryError = {name: e.name, message: e.message, code: e.code || null, params: e.params}

            if (transaction) {
                transactionData.push({
                    status: TransactionStatus.ERROR,
                    error: WalletUtils.formatError(e),
                    createdAt: new Date(),
                })

                transaction.update({
                    status: TransactionStatus.ERROR,
                    data: JSON.stringify(transactionData)
                })
            }

            if (pendingTransaction) {
                pendingTransactionData.push({
                    status: TransactionStatus.ERROR,
                    error: WalletUtils.formatError(e),
                    createdAt: new Date(),
                })

                pendingTransaction.update({
                    status: TransactionStatus.ERROR,
                    data: JSON.stringify(pendingTransactionData)
                })
            }
            setStatusMessage(undefined)
        }
        

        // PERF: Total recovery round timing
        const perfEnd = performance.now()
        log.info('[PERF] ====== RECOVERY ROUND END ======')
        log.info('[PERF] Total round time:', { ms: (perfEnd - perfStart).toFixed(2) })

        setLastRecoveredAmount(recoveredAmount)
        setTotalRecoveredAmount(prevTotalRecoveredAmount => prevTotalRecoveredAmount + recoveredAmount)
        setStartIndex(startIndex + RESTORE_INDEX_INTERVAL)
        setEndIndex(endIndex + RESTORE_INDEX_INTERVAL)
        setStatusMessage(undefined)
        setIsLoading(false)

        if(recoveredAmount > 0) {
            const currency = getCurrency(selectedKeyset?.unit as MintUnit)
            setResultModalInfo({
                status: TransactionStatus.COMPLETED,
                message: translate("recovery_recoveredResult", {
                  formattedCurrency: formatCurrency(recoveredAmount, currency.code),
                  code: currency.code
                })
            })
        } else {
            if(recoveryError) {
                setResultModalInfo({
                    status: TransactionStatus.ERROR,
                    message: recoveryError.message
                })
            } else {
                if(alreadySpentAmount > 0) {
                    setResultModalInfo({
                        status: TransactionStatus.EXPIRED,
                        message: translate("recovery_resultSpent")
                    })
                } else {
                    setResultModalInfo({
                        status: TransactionStatus.EXPIRED,
                        message: translate("recovery_resultExpired")
                    })
                }
            }
        }

        toggleResultModal() // open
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

                userSettingsStore.setIsOnboarded(true)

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
            // Same reason as in ImportBackupScreen: cached CashuWallet instances
            // carry the old bip39 seed and the keychain cache does not reach them.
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

            // Recovery is now also an EXIT from onboarding: OrphanedSeedScreen sends a
            // user here who has agreed to the terms but never reached the end of
            // WelcomeScreen, the only other place this is set. Without it they would
            // land in the wallet and then be shown the terms again on the next cold
            // start. A no-op for the usual caller, who is onboarded already.
            userSettingsStore.setIsOnboarded(true)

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
    const inputBg = useThemeColor('background')
    const inputText = useThemeColor('text')
    const headerTitle = useThemeColor('headerTitle')


return (
    <Screen contentContainerStyle={$screen} preset="fixed">
        {isRecoveryStarted ? (
        <Header/> 
        ) : (
        <Header                
            leftIcon='faArrowLeft'
            onLeftPress={() => onBack()}                            
        /> 
        )}
        <View style={[$headerContainer, {backgroundColor: headerBg}]}>            
            <Text preset="heading" tx="seedRecoveryScreenTitle" style={{color: headerTitle, zIndex: 10}} />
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
            <>
            {isValidMnemonic && (
                                                        
                <Card
                    style={$card}
                    HeadingComponent={
                        <>
                        <ListItem
                            tx="recoveryFromMints"
                            subTx={mintsStore.mintCount > 0 ? undefined : "recoveryFromMintsDesc"}
                            LeftComponent={<View style={[$numIcon, {backgroundColor: numIconColor}]}><Text tx='seedRecoveryStep2'/></View>} 
                            RightComponent={mintsStore.mintCount > 0 ? (
                                <View style={$rightContainer}>
                                    <Button
                                        onPress={onAddMints}
                                        tx='seedRecoveryMints'
                                        preset='secondary'                                           
                                    /> 
                                </View>
                                ) : (undefined)        
                            }                        
                            style={$item}                            
                        />
                        {mintsStore.mintCount === 0 && (
                            <View style={$buttonContainer}>
                                <Button
                                    onPress={onAddMints}
                                    tx="addMints"
                                /> 
                            </View>
                        )}
                        </>
                    }
                    ContentComponent={
                        <>
                        {mintsStore.mints.map((mint: Mint, index: number) => (
                            <MintListItem
                            key={mint.mintUrl}
                            mint={mint}
                            mintBalance={proofsStore.getMintBalance(mint.mintUrl)}
                            selectedUnit={selectedKeyset?.unit as MintUnit}
                            onMintSelect={() => onMintSelect(mint)}
                            isSelectable={true}
                            isSelected={selectedMintUrl === mint.mintUrl}                                  
                            separator={index === 0 ? 'both' : 'bottom'}
                            />
                        ))}
                        </>
                    }
                    FooterComponent={
                        <>
                            {mintsStore.mintCount > 0 && selectedMintUrl && (
                            <>
                                <View style={$buttonContainer}>               
                                    <Button
                                        onPress={startRecovery}
                                        tx={startIndex === 0 ? 'startRecovery' : 'nextInterval'}
                                        preset={(startIndex === 0 ||  totalRecoveredAmount == 0) ? 'default' : 'secondary'}
                                        style={{marginRight: spacing.small}}
                                        disabled={selectedMintUrl ? false : true}    
                                    />
                                    {(startIndex > 0 || totalRecoveredAmount > 0) && (
                                        <Button
                                            onPress={onCompleteAddress}
                                            tx="commonCompleted"                                                        
                                            preset='secondary'                                        
                                        />
                                    )} 
                                </View>

                                <View style={[$buttonContainer,{marginTop: 0}]}>
                                <Text 
                                    text={translate("recovery_intervalParam", { 
                                        startIndex: startIndex,
                                        endIndex: endIndex
                                    })} 
                                    size='xxs' 
                                    style={{color: textHint, alignSelf: 'center', marginTop: spacing.small}}
                                />
                                <Pressable onPress={toggleIndexModal}>
                                    <Text 
                                        tx="recovery_setManually"
                                        size='xxs' 
                                        style={{color: textHint, alignSelf: 'center', marginTop: spacing.small}}
                                    />  
                                </Pressable>                                    
                                </View>
                                <View style={[$buttonContainer,{marginTop: 0}]}>
                                <Text 
                                    text={translate("recovery_keysetID", { 
                                        id: selectedKeyset?.id,
                                        unit: selectedKeyset?.unit  
                                    })}
                                    size='xxs' 
                                    style={{color: textHint, alignSelf: 'center', marginTop: spacing.extraSmall}}
                                />
                                {selectedMintKeysets.length > 1 && (
                                    <Pressable onPress={toggleKeysetModal}>
                                        <Text 
                                            tx="recovery_selectAnotherKeyset"
                                            size='xxs' 
                                            style={{color: textHint, alignSelf: 'center', marginTop: spacing.extraSmall}}
                                        />  
                                    </Pressable> 
                                )}                                                                       
                                </View>
                            </>  
                            )}
                            {mintsStore.mintCount > 0 && !selectedMintUrl && (
                                <Text 
                                    tx='recovery_selectMintFrom'
                                    size='xxs' 
                                    style={{color: textHint, alignSelf: 'center', margin: spacing.large}}
                                />
                            )}
                        </>   
                    }         
                />
            )}                
            </>
        </ScrollView>
        <BottomModal
        isVisible={isIndexModalVisible}
        ContentComponent={
            <View style={$indexContainer}>
                <Text tx="setStartIndex" preset="subheading" />
                <View style={{flexDirection: 'row', alignItems: 'center'}}>
                    <TextInput
                        ref={indexInputRef}
                        onChangeText={index => setStartIndexString(index)}
                        value={startIndexString}
                        style={[$noteInput, {backgroundColor: inputBg, color: inputText}]}
                        maxLength={8}
                        selectTextOnFocus={true}
                        keyboardType='numeric'
                        textAlign='right'
                    />
                    <Button
                        tx='commonSave'
                        onPress={onResetStartIndex}
                    />
                </View>
                <Text 
                    tx="recovery_startIndexDesc"
                    size='xxs' 
                    style={{color: textHint, margin: spacing.small}}
                />
            </View>
        }
        onBackButtonPress={toggleIndexModal}
        onBackdropPress={toggleIndexModal}
        />
        <BottomModal
        isVisible={isKeysetModalVisible}
        // style={{alignItems: 'stretch'}} 
        HeadingComponent={<Text tx="recovery_selectKeyset" style={{textAlign: 'center', margin: spacing.small}}/>}
        ContentComponent={
            <FlatList
                data={selectedMintKeysets}
                numColumns={2}
                renderItem={({ item, index }) => {                                
                    return(
                        <Button
                            key={index}
                            preset={selectedKeyset?.id === item.id ? 'default' : 'secondary'}
                            onPress={() => onKeysetIdSelect(item)}
                            text={`${item.id} (${item.unit})`}
                            style={{minWidth: scale(80), margin: spacing.extraSmall}}
                            textStyle={$sizeStyles.xxs}
                        />
                    )
                }}
                keyExtractor={(item) => item.id} 
                style={{ flexGrow: 0  }}
            />
        }
        FooterComponent={
            <Button                
                preset={'secondary'}
                onPress={toggleKeysetModal}
                tx='commonClose'
                style={{marginTop: spacing.small}}
            />}
        onBackButtonPress={toggleKeysetModal}
        onBackdropPress={toggleKeysetModal}
        />
        <BottomModal
        isVisible={isResultModalVisible ? true : false}          
        ContentComponent={
            <>
            {resultModalInfo &&
                resultModalInfo.status === TransactionStatus.COMPLETED && (
                <>
                    <ResultModalInfo
                    icon="faCheckCircle"
                    iconColor={colors.palette.success200}
                    title={translate("recovery_success")}
                    message={resultModalInfo?.message}
                    />
                    <View style={$buttonContainer}>
                    <Button
                        preset="secondary"
                        tx='commonClose'
                        onPress={toggleResultModal}
                    />
                    </View>
                </>
                )}
            {resultModalInfo &&
                resultModalInfo.status === TransactionStatus.ERROR && (
                <>
                    <ResultModalInfo
                    icon="faTriangleExclamation"
                    iconColor={colors.palette.angry500}
                    title={translate("recovery_failed")}
                    message={resultModalInfo?.message}
                    />
                    <View style={$buttonContainer}>
                    <Button
                        preset="secondary"
                        tx='commonClose'
                        onPress={toggleResultModal}
                    />
                    </View>
                </>
                )}
            {resultModalInfo &&
                resultModalInfo.status === TransactionStatus.EXPIRED && (
                <>
                    <ResultModalInfo
                    icon='faInfoCircle'
                    iconColor={colors.palette.neutral400}
                    title={translate("noEcashRecovered")}
                    message={resultModalInfo?.message}
                    />
                    <View style={$buttonContainer}>
                    <Button
                        preset="secondary"
                        tx='commonClose'
                        onPress={toggleResultModal}
                    />
                    </View>
                </>
                )}
            </>
        }
        onBackButtonPress={toggleResultModal}
        onBackdropPress={toggleResultModal}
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

const $mnemonicInput: TextStyle = {
    // flex: 1,    
    borderRadius: spacing.small,    
    fontSize: 16,
    padding: spacing.small,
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
