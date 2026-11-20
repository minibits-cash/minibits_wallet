import {observer} from 'mobx-react-lite'
import React, {FC, useRef, useState} from 'react'
import {Alert, Platform, ScrollView, TextInput, TextStyle, View, ViewStyle, TextInputInstance} from 'react-native'
import Clipboard from '@react-native-clipboard/clipboard'
import {
    MINIBITS_MINT_URL 
} from '@env'
import {colors, spacing, typography, useThemeColor} from '../theme'
import {
  Button,
  Icon,
  Card,
  Screen,
  Loading,
  InfoModal,
  ErrorModal,
  ListItem,
  BottomModal,
  Text,
  MintIcon,
} from '../components'
import {Mint} from '../models/Mint'
import {useStores} from '../models'
import {useHeader} from '../utils/useHeader'
import {log} from '../services/logService'
import {normalizeMintUrl} from '../services/cashu/mintUrl'
import AppError, { Err } from '../utils/AppError'
import {translate} from '../i18n'
import {MintListItem} from './Mints/MintListItem'
import {verticalScale} from '@gocodingnow/rn-size-matters'
import { SvgXml } from 'react-native-svg'
import { ScanIcon } from '../components/ScanIcon'
import { isStateTreeNode } from 'mobx-state-tree'
import { MintKeyset } from '@cashu/cashu-ts'
import { QRShareModal } from '../components/QRShareModal'
import { StaticScreenProps, useNavigation } from '@react-navigation/native'

type Props = StaticScreenProps<{}>

export const MintsScreen = observer(function MintsScreen({ route }: Props) {
    const navigation = useNavigation()    
    useHeader({
      leftIcon: 'faArrowLeft',
      onLeftPress: () => navigation.goBack(),
    })

    const {mintsStore, proofsStore, walletStore, userSettingsStore} = useStores()    
    const mintInputRef = useRef<TextInputInstance>(null)

    const [mintUrl, setMintUrl] = useState('')
    const [defaultMintUrl, setDefaultMintUrl] = useState<string>(MINIBITS_MINT_URL)
    const [selectedMint, setSelectedMint] = useState<Mint | undefined>()
    const [info, setInfo] = useState('')
    const [error, setError] = useState<AppError | undefined>()
    const [pendingError, setPendingError] = useState<AppError | undefined>()
    const [isLoading, setIsLoading] = useState(false)
    const [isAddMintVisible, setIsAddMintVisible] = useState(false)
    const [isMintMenuVisible, setIsMintMenuVisible] = useState(false)
    const [isShareModalVisible, setIsShareModalVisible] = useState(false)


    const toggleAddMintModal = async function () {
      if (isAddMintVisible) {
        setIsAddMintVisible(false)
        setMintUrl('')
        setSelectedMint(undefined)
      } else {
        setIsAddMintVisible(true)
      }
    }

    const toggleMintMenuModal = () => setIsMintMenuVisible(previousState => !previousState)
    const toggleShareModal = () => {      
      if(isShareModalVisible) {
        setSelectedMint(undefined)
      }
      setIsShareModalVisible(previousState => !previousState)      
    }

    const pasteMintUrl = async () => {
      const url = await Clipboard.getString()
      try {
        new URL(url)
        setMintUrl(url)
      } catch (e) {
        setInfo(translate('mintsScreen_invalidUrl'))
      }
    }


    const gotoScan = function () {
        toggleAddMintModal()
        // @ts-ignore
        navigation.navigate('WalletNavigator', { 
          screen: 'Scan', 
          params: {unit: userSettingsStore.preferredUnit}
        })
    }


    const gotoInfo = function () {        
        if(!selectedMint) {return}
        // @ts-ignore
        navigation.navigate('MintInfo', {mintUrl: selectedMint?.mintUrl})
        onMintUnselect()
    }

    
    const addMint = async function () {
        setIsAddMintVisible(false)

        if (mintsStore.alreadyExists(mintUrl)) {
          const msg = translate('mintsScreen_mintExists')
          log.trace(msg)
          setInfo(msg)
          return
        }

        try {
            toggleAddMintModal() // close
            setIsLoading(true)
            await mintsStore.addMint(mintUrl)
            setInfo(translate('mintsScreen_mintAdded'))
        } catch (e: any) {
            setMintUrl('')
            if (Platform.OS === 'ios') {
                setPendingError(e)
            } else {
                handleError(e)
            }
        } finally {
            setMintUrl('')
            setIsLoading(false)            
        }
    }


    const updateMint = async function () {
        if (!selectedMint) {return}

        try {          
          setIsLoading(true)
          toggleMintMenuModal()
          await mintsStore.updateMint(selectedMint.mintUrl)          
          setInfo(translate("mintSettingsUpdated"))
        } catch (e: any) {          
          handleError(e)
        } finally {  
          setSelectedMint(undefined)          
          setIsLoading(false)
        }
    }


    const updateMintUrlStart = async function () {
      if (!selectedMint) {return}
      toggleMintMenuModal()
      // iOS can't present a native modal while another is still dismissing
      if(Platform.OS === 'ios') {
        setTimeout(() => setIsAddMintVisible(true), 500)
      } else {
        setIsAddMintVisible(true)
      }
    }


    const updateMintUrl = async function () {
      if (!selectedMint) {return}
      try {
        if (isStateTreeNode(selectedMint)) { // update URL of existing mint
          // Normalize before anything else: rejects a malformed or non-https url
          // without a network round-trip, and yields the exact string that will be
          // stored — so the keyset check below runs against that same url.
          const normalized = normalizeMintUrl(mintUrl)

          // Fast-fail ahead of the fetch. setMintUrl re-checks and remains the
          // authority; renaming to the url already held is a no-op there, so it
          // must not be reported as a duplicate here either.
          if(normalized !== selectedMint.mintUrl && mintsStore.mintExists(normalized)) {
            throw new AppError(Err.VALIDATION_ERROR, 'Mint with this URL already exists.')
          }

          toggleAddMintModal() // close
          setIsLoading(true)
          // Checks the mint is reachable on the new url AND is the same mint, by
          // matching keysets against the ones we already hold.
          const keysets: MintKeyset[] = await walletStore.getMintKeysets(normalized)
          const matchingKeyset = keysets.find(keyset => selectedMint.keysets?.some(k => k.id === keyset.id))

          if(!matchingKeyset) {
            throw new AppError(Err.VALIDATION_ERROR, 'No keyset match, provided URL likely points to a different mint.')
          }

          selectedMint.setMintUrl!(normalized)
        }
      } catch (e: any) {
        handleError(e)
      } finally {
        setMintUrl('')
        setIsLoading(false)
        onMintUnselect() // close
      }
    }


    const addDefaultMint = async function () {
        setMintUrl(defaultMintUrl)
        toggleAddMintModal()
    }


	const removeMint = async function () {
        if (!selectedMint) {return}

        if(mintsStore.allMints.length === 1) {
          setInfo(translate('mintsScreen_keepAtLeastOneMint'))
          return
        }

        const proofsByMint = proofsStore.getByMint(selectedMint.mintUrl, {state: 'UNSPENT'})
        const pendingProofsByMint = proofsStore.getByMint(selectedMint.mintUrl, {state: 'PENDING'})
        let message: string = ''

        if (proofsByMint && proofsByMint.length > 0) {
          message = translate("removingMintLostBalanceWarning") + `\n\n`
        }
        message += translate("confirmMintRemoval", { hostname: selectedMint.hostname, shortname: selectedMint.shortname })

        Alert.alert(
        translate("warning"),
        message,
            [
            {
                text: translate('commonCancel'),
                style: 'cancel',
                onPress: () => {
                // Action canceled
                },
            },
            {
                text: translate('commonConfirm'),
                onPress: () => {
                try {
                    onMintUnselect()
                    setIsMintMenuVisible(false)
                    mintsStore.removeMint(selectedMint as Mint)
                    if (proofsByMint && proofsByMint.length > 0) {
                        proofsStore.moveToSpent(proofsByMint)           
                    }
                    if (pendingProofsByMint && pendingProofsByMint.length > 0) {
                        proofsStore.moveToSpent(pendingProofsByMint)           
                    }
                    setInfo(translate('mintsScreen_mintRemoved'))
                } catch (e: any) {
                    handleError(e)
                }
                },
            },
            ],
        )
    }

    const blockMint = async function () {
      if (!selectedMint) return
      try {
        mintsStore.blockMint(selectedMint as Mint)
        setInfo(translate('mintsScreen_mintBlocked'))
      } catch (e: any) {
        handleError(e)
      } finally {
        onMintUnselect()
      }
    }

    const unblockMint = async function () {
      if (!selectedMint) return
      try {
        mintsStore.unblockMint(selectedMint as Mint)
        setInfo(translate('mintsScreen_mintUnblocked'))
      } catch (e: any) {
        handleError(e)
      } finally {
        onMintUnselect()
      }
    }

    const onMintSelect = function (mint: Mint) {
      setSelectedMint(mint)
      toggleMintMenuModal()
    }

    const onMintUnselect = function () {
      setSelectedMint(undefined)
      toggleMintMenuModal()
    }

    const onShare = function () {
      if (!selectedMint) return
      toggleMintMenuModal()
      if(Platform.OS === 'ios') {
        setTimeout(() => {
          toggleShareModal()
        }, 500)
      } else {
        toggleShareModal()
      }
    }

    const handleError = function (e: AppError) {
      setIsLoading(false)
      setError(e)
    }

    const headerBg = useThemeColor('header')
    const iconColor = useThemeColor('textDim')
    const inputBg = useThemeColor('background')
    const inputText = useThemeColor('text')
    const headerTitle = useThemeColor('headerTitle')
    const buttonBorder = useThemeColor('card')
    const placeholderTextColor = useThemeColor('textDim')

    return (
      <Screen preset='fixed' contentContainerStyle={$screen}>
        <View style={[$headerContainer, {backgroundColor: headerBg}]}>
          <Text preset="heading" tx="manageMints" style={{color: headerTitle, fontFamily: typography.primary?.medium}} />
        </View>
        <ScrollView style={$contentContainer}>
            <Card
                style={$actionCard}
                ContentComponent={
                    <>
                    <ListItem
                        tx='mintsScreen_addMint'
                        LeftComponent={<Icon
                            containerStyle={$iconContainer}
                            icon="faPlus"
                            size={spacing.medium}
                            color={iconColor}                  
                        />
                        }                
                        style={$actionItem}
                        onPress={toggleAddMintModal}
                    />
                    {!mintsStore.alreadyExists(defaultMintUrl) && (
                    <ListItem
                        tx="mintsScreen_addMintMinibits"
                        LeftComponent={<SvgXml 
                            width={spacing.medium} 
                            height={spacing.medium} 
                            xml={MintIcon}
                            fill={iconColor}
                            style={{marginLeft: spacing.extraSmall, marginRight: spacing.large}}
                        />
                        }                
                        style={$actionItem}
                        onPress={addDefaultMint}
                        topSeparator={true}
                    />
                    )}
                    </>
                }
            />
          {mintsStore.mintCount > 0 && (
            <Card
              style={$card}
              ContentComponent={
                <>
                  {mintsStore.mints.map((mint: Mint, index: number) => (
                    <MintListItem
                      key={mint.mintUrl}
                      mint={mint}
                      onMintSelect={() => onMintSelect(mint)}
                      isSelectable={true}
                      isSelected={selectedMint?.mintUrl === mint.mintUrl}
                      isBlocked={mintsStore.isBlocked(mint.mintUrl as string)}
                      isUnitVisible={true}
                      separator={index !== 0 ? 'top' : undefined}
                    />
                  ))}
                </>
              }
            />
          )}
          {isLoading && <Loading />}
        </ScrollView>
        <BottomModal
          isVisible={isMintMenuVisible ? true : false}
          style={{alignItems: 'stretch'}}          
          ContentComponent={
            <View style={{}}>
              <ListItem
                leftIcon="faInfoCircle"
                onPress={gotoInfo}
                tx='mintsScreen_mintInfo'
                bottomSeparator={true}
                style={{paddingHorizontal: spacing.medium}}
              />
              <ListItem
                leftIcon="faQrcode"
                onPress={onShare}
                tx="mintsScreen_share"
                bottomSeparator={true}
                style={{paddingHorizontal: spacing.medium}}
              />
              <ListItem
                leftIcon='faRotate'
                onPress={updateMint}
                tx="mintsScreen_refreshMintSettings"
                bottomSeparator={true}
                style={{paddingHorizontal: spacing.medium}}
              />
              {mintsStore.isBlocked(selectedMint?.mintUrl as string) ? (
                <ListItem
                  leftIcon="faShieldHalved"
                  onPress={unblockMint}
                  tx='mintsScreen_unblockMint'
                  bottomSeparator={true}
                  style={{paddingHorizontal: spacing.medium}}
                />
              ) : (
                <ListItem
                  leftIcon="faShieldHalved"
                  onPress={blockMint}
                  tx='mintsScreen_blockMint'
                  bottomSeparator={true}
                  style={{paddingHorizontal: spacing.medium}}
                />
              )}
              <ListItem
                leftIcon='faGlobe'
                onPress={updateMintUrlStart}
                tx="mintsScreen_updateMintUrl"
                bottomSeparator={true}
                style={{paddingHorizontal: spacing.medium}}
              />
              <ListItem
                leftIcon="faXmark"
                onPress={removeMint}
                tx='mintsScreen_removeMint'
                bottomSeparator={true}
                style={{paddingHorizontal: spacing.medium}}
              />              
            </View>
          }
          onBackButtonPress={onMintUnselect}
          onBackdropPress={onMintUnselect}
        />
        <BottomModal
          isVisible={isAddMintVisible ? true : false}
          onModalHide={() => {
            if (pendingError) {
              handleError(pendingError)
              setPendingError(undefined)
            }
          }}
          ContentComponent={
            <View style={$bottomModal}>            
                <Text
                    preset="subheading"
                    tx={selectedMint ? 'mintsScreen_updateMintUrl' : 'mintsScreen_addMintUrl'}
                    // style={{marginBottom: spacing.medium, textAlign: 'center'}}
                />
                <View style={{flexDirection: 'row', alignItems: 'stretch', marginTop: spacing.small}}>
                        <View style={[$inputWrap, {backgroundColor: inputBg}]}>
                            <TextInput
                                ref={mintInputRef}
                                onChangeText={mintUrl => setMintUrl(mintUrl)}
                                onFocus={() => mintUrl.length === 0 ? setMintUrl('https://') : undefined}
                                autoCapitalize='none'
                                keyboardType='url'
                                value={mintUrl}
                                style={[$mintInput, $inputInWrap, {color: inputText}]}
                                maxLength={200}
                                placeholder='https://'
                                placeholderTextColor={placeholderTextColor}
                            />
                        </View>
                        <Button
                            preset='secondary'
                            accessibilityLabel={translate('commonPaste')}
                            LeftAccessory={() => <Icon icon='faPaste' color={iconColor} size={spacing.medium} />}
                            style={{
                                ...$buttonFitInput,
                                ...$iconButton,
                                borderRadius: 0,
                                borderLeftWidth: 1,
                                borderLeftColor: buttonBorder
                            }}
                            onPress={pasteMintUrl}
                        />
                        <Button
                            preset='secondary'
                            accessibilityLabel={translate('commonScan')}
                            LeftAccessory={() => <SvgXml xml={ScanIcon} width={spacing.medium} height={spacing.medium} fill={iconColor} />}
                            style={{
                                ...$buttonFitInput,
                                ...$iconButton,
                                borderTopLeftRadius: 0,
                                borderBottomLeftRadius: 0,  
                                marginHorizontal: 1,                                
                            }}
                            onPress={gotoScan}
                        />
                </View>
                <View style={$buttonContainer}>
                  {selectedMint ? (
                      <Button
                        tx='commonUpdate'
                        style={{
                            // borderTopLeftRadius: 0,
                            // borderBottomLeftRadius: 0,                                
                            marginRight: spacing.small,
                            minWidth: 80
                        }}
                        onPress={updateMintUrl}
                      />  
                  ) : (
                      <Button
                        tx='commonSave'
                        style={{
                            // borderTopLeftRadius: 0,
                            // borderBottomLeftRadius: 0,                                
                            marginRight: spacing.small,
                            minWidth: 80
                        }}
                        onPress={addMint}
                      />                    
                  )}
                    
                    <Button
                        tx='commonCancel'
                        onPress={toggleAddMintModal}
                        preset="secondary"
                    />
                </View>            
            </View>
          }
          onBackButtonPress={toggleAddMintModal}
          onBackdropPress={toggleAddMintModal}          
        />
        {selectedMint && (
          <QRShareModal
              data={selectedMint.mintUrl}
              shareModalTx='mintsScreen_share'
              subHeading={selectedMint?.shortname}
              type='URL'
              isVisible={isShareModalVisible}
              onClose={toggleShareModal}
          />
        )}
        {error && <ErrorModal error={error} />}
        {info && <InfoModal message={info} />}
      </Screen>
    )
}) 



const $screen: ViewStyle = {

}

const $headerContainer: TextStyle = {
  alignItems: 'center',
  paddingBottom: spacing.medium,
  height: spacing.screenHeight * 0.15,
}

const $contentContainer: TextStyle = {
  marginTop: -spacing.extraLarge * 1.5,
  padding: spacing.extraSmall,
}

const $actionCard: ViewStyle = {
  marginBottom: spacing.small,
  minHeight: 70,
  paddingVertical: 0,  
}

const $actionItem: ViewStyle = {
  paddingHorizontal: spacing.small,
  paddingLeft: 0,
}

const $card: ViewStyle = {
    marginBottom: spacing.small,
  // paddingTop: 0,
}

const $bottomModal: ViewStyle = {  
  alignItems: 'center',
}

const $mintInput: TextStyle = {
    flex: 1,    
    borderTopLeftRadius: spacing.extraSmall,
    borderBottomLeftRadius: spacing.extraSmall,
    fontSize: verticalScale(16),
    padding: spacing.small,
}

// the attached buttons follow the input's height, not the Button's 50pt minimum
// Paste and Scan the same width, whatever their icons' proportions
const $iconButton: ViewStyle = {
    width: spacing.huge,
    paddingLeft: 0,
    paddingRight: 0,
}

const $buttonFitInput: ViewStyle = {
    minHeight: 0,
    paddingVertical: 0,
}

const $textField: ViewStyle = {
  marginBottom: spacing.large,
}

const $buttonContainer: ViewStyle = {
  flexDirection: 'row',
  alignSelf: 'center',
  marginTop: spacing.medium,
}

const $iconContainer: ViewStyle = {
  padding: spacing.extraSmall,
  alignSelf: 'center',
  marginRight: spacing.medium,
}

// Holds the field background. A TextInput is a measured (text) node, so Yoga rounds
// its bottom edge up to the pixel grid while the attached buttons round to nearest,
// leaving them a pixel short. A plain View rounds like the buttons do.
const $inputWrap: ViewStyle = {
    flex: 1,
    justifyContent: 'center',
    borderTopLeftRadius: spacing.extraSmall,
    borderBottomLeftRadius: spacing.extraSmall,
}

const $inputInWrap: TextStyle = {
    flex: 0,
}
