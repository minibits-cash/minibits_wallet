import {observer} from 'mobx-react-lite'
import React, {useState, useEffect, useCallback, useRef} from 'react'
import {StaticScreenProps, useFocusEffect, useNavigation} from '@react-navigation/native'
import {
  TextStyle,
  ViewStyle,
  View,
  AppState,
  FlatList,
  Pressable,
  Linking,
  LayoutAnimation,
  Platform,
} from 'react-native'
import {moderateScale, verticalScale} from '@gocodingnow/rn-size-matters'
import { SvgXml } from 'react-native-svg'
import { TabView } from 'react-native-tab-view'
import {useThemeColor, spacing, colors, typography} from '../theme'
import {
  Button,
  Icon,
  Screen,
  Text,
  Card,
  ListItem,
  InfoModal,
  Loading,
  BottomModal,
  ErrorModal,
  Header,
  MintIcon,
  SegmentedTabBar,
} from '../components'
import EventEmitter from '../utils/eventEmitter'
import {useStores} from '../models'
import {Mint, UnitBalance} from '../models/Mint'
import {MintsByUnit} from '../models/MintsStore'
import {Database, HANDLE_CLAIM_TASK, HANDLE_RECEIVED_EVENT_TASK, log, NostrClient, WalletTaskResult} from '../services'
import {TransactionStatus} from '../models/Transaction'
import {TransactionListItem} from './Transactions/TransactionListItem'
import {WalletTask} from '../services'
import {translate} from '../i18n'
import AppError, { Err } from '../utils/AppError'
import {
    MINIBITS_MINT_URL,
} from '@env'
import { IncomingParser } from '../services/incomingParser'
import { NfcService } from '../services/nfcService'
import { StandingOrderService } from '../services/standingOrders/standingOrderService'
import useIsInternetReachable from '../utils/useIsInternetReachable'
import { CurrencySign } from './Wallet/CurrencySign'
import { CurrencyCode, MintUnit, MintUnitCurrencyPairs, convertToFromSats, getCurrency } from "../services/wallet/currency"
import { CurrencyAmount } from './Wallet/CurrencyAmount'
import { LeftProfileHeader } from './ContactsScreen'
import { getUnixTime } from 'date-fns/getUnixTime'
import FastImage from 'react-native-fast-image'
import { HotUpdater } from '@hot-updater/react-native'
import { NfcIcon } from '../components/NfcIcon'

const MINT_CHECK_INTERVAL = 60

type Props = StaticScreenProps<{
    scannedMintUrl?: string
}>

export const WalletScreen = observer(function WalletScreen({ route }: Props) {
    const navigation = useNavigation() 
    const {        
        mintsStore, 
        proofsStore, 
        transactionsStore,          
        userSettingsStore, 
        nwcStore,
        walletProfileStore,
        walletStore
    } = useStores()        
    
    const appState = useRef(AppState.currentState)
    const lastMintCheckRef = useRef<number>(0)
    const lastBackgroundTimestampRef = useRef<number>(0)
    const isOnlineRef = useRef<boolean>(false)
    const isInternetReachable = useIsInternetReachable()
    const groupedMints: MintsByUnit[] = mintsStore.groupedByUnit

    // Tab view by unit
    const [routes] = useState(
        groupedMints.map((mintUnit) => ({
            key: mintUnit.unit,
            title: getCurrency(mintUnit.unit).code            
        }))
    )
    const [tabIndex, setTabIndex] = useState(0)
    const [currentUnit, setCurrentUnit] = useState<MintUnit>(groupedMints.length > 0 ? groupedMints[0].unit : 'sat')

    const [info, setInfo] = useState<string>('')
    const [defaultMintUrl, setDefaultMintUrl] = useState<string>(MINIBITS_MINT_URL)
    const [pendingCount, setPendingCount] = useState<number>(0)
    const [error, setError] = useState<AppError | undefined>()
    const [isLoading, setIsLoading] = useState<boolean>(false)
    const [isMintsModalVisible, setIsMintsModalVisible] = useState<boolean>(false)
    const [isUpdateAvailable, setIsUpdateAvailable] = useState<boolean>(false)
    const [isUpdateModalVisible, setIsUpdateModalVisible] = useState<boolean>(false)
    const [isSendModalVisible, setIsSendModalVisible] = useState<boolean>(false)
    const [isReceiveModalVisible, setIsReceiveModalVisible] = useState<boolean>(false)
    const [headerTitle, setHeaderTitle] = useState<string>('')
    const [headerStyle, setHeaderStyle] = useState<'success' | 'warning' | 'error'>('success')
    const [updateDescription, setUpdateDescription] = useState<string>('')
    const [updateSize, setUpdateSize] = useState<string>('')
    const [isNativeUpdateAvailable, setIsNativeUpdateAvailable] = useState<boolean>(false)
    const [isOnline, setIsOnline] = useState(false)
    // Measured heights used to size the TabView so it hugs the active tab's
    // content (header balance block + transactions card) without clipping it.
    const [tabSceneHeight, setTabSceneHeight] = useState(0)
    const [tabBarHeight, setTabBarHeight] = useState(0)
    const [nwcBandHeight, setNwcBandHeight] = useState(0)
    
    useEffect(() => {
      if (isInternetReachable !== null) {
        // Update ref immediately (for use in handlers/async)
        isOnlineRef.current = isInternetReachable
    
        // Only update state if it's a real change → triggers re-render
        if (isInternetReachable !== isOnline) {
          log.trace('[Online] status change', {isInternetReachable})
          setIsOnline(isInternetReachable)
        }
      }
    }, [isInternetReachable])

    // On app start
    useEffect(() => {
        const checkForUpdate = async () => {
            try {
                const updateInfo = await HotUpdater.checkForUpdate({
                    updateStrategy: "fingerprint",
                })

                log.trace('[checkForUpdate]', {updateInfo})

                if (!updateInfo) {
                    return
                }

                if(!__DEV__) {
                    if (updateInfo.shouldForceUpdate) {
                        // Forced/emergency update: download and reload immediately WITHOUT
                        // showing the update modal. The modal would only flash for the brief
                        // moment before the bundle reloads, and mounting a Portal-hosted modal
                        // right as HotUpdater.reload() tears down the JS runtime can trip
                        // React's "Maximum update depth exceeded" guard.
                        const isDownloaded = await updateInfo.updateBundle()
                        if(isDownloaded) {
                            await HotUpdater.reload()
                        }
                    } else {
                        // Optional update: surface the modal so the user can choose to apply it.
                        setIsUpdateAvailable(true)
                        setUpdateDescription(updateInfo.message || '')
                        toggleUpdateModal()
                    }
                }
                
            } catch (e: any) {
                log.error(e)
                return false
            }
        } 
        
        setTimeout(() => {
            if(!isOnlineRef.current) {
                return
            }
            checkForUpdate()
        }, 500)
        
    }, []) 

    // On app start
    useEffect(() => {        
        const getInitialData  = async () => {
            // If the app was COLD-launched by an NFC tap (e.g. another wallet's HCE share,
            // with Minibits picked in the OS chooser), route the decoded tag to the NFC pay
            // screen. getLaunchNdefText returns undefined for non-NFC launches, so a normal
            // deep link falls through to Linking below.
            const nfcText = await NfcService.getLaunchNdefText()
            if (nfcText) {
                handleNfcData(nfcText)
                return
            }

            // get deeplink data if any
            const url = await Linking.getInitialURL()

            if (url) {
                handleDeeplink({url})
                return // skip further processing so that it does not slow down or clash deep link
            }

            if (nwcStore.all.length > 0) {
                nwcStore.resetDailyLimits()
            }
            
            if(!isOnlineRef.current) { 
                log.trace('[isOnline] Offline → skipping getInitialData')
                return 
            }
            
            if(groupedMints.length === 0) {
                await addMint()
            }

            // Only once on startup - Create websocket subscriptions to receive tokens or payment requests by NOSTR DMs                    
            WalletTask.receiveEventsFromRelaysQueue()           

            // Set wallet tab to preferred unit
            const preferredUnit: MintUnit = userSettingsStore.preferredUnit
            const preferredTabIndex = routes.findIndex(route => route.key === preferredUnit)
            if(preferredTabIndex === -1 && routes.length > 0) {
                // preferred unit's mints were all removed → reset to the first available unit
                userSettingsStore.setPreferredUnit(routes[0].key)
            } else if(tabIndex !== preferredTabIndex) {
                onTabChange(preferredTabIndex)
            }

            // Create websocket subscriptions to receive NWC requests from remote wallets (if any)
            // go through websockets only if remote notifications not working as push data messages are
            // delivered even if notifications are disabled on device                        
            if(!walletProfileStore.device) {nwcStore.listenForNwcEvents()}
            // Advertise NIP-44 to NWC clients; no-op unless the info event changed
            nwcStore.publishInfoEvent()
            // if(__DEV__) NotificationService.createNwcListenerNotification()
        }

        const handleReceivedEventTaskResult  = async (result: WalletTaskResult) => {
            log.trace('[handleReceivedEventTaskResult]')
            if(result.error && isOnlineRef.current) {
                handleError(result.error)
            }      
        }

        const handleClaimTaskResult  = async (result: WalletTaskResult) => {
            log.trace('[handleClaimTaskResult]')

            if(result.error && isOnlineRef.current) {
                handleError(result.error)
            }
        }
        
        Linking.addEventListener('url', handleDeeplink)
        // WARM resume: app backgrounded, then brought to foreground by an NFC tap. The tag
        // arrives via the DiscoverBackgroundTag event (no data URI for text records, so
        // Linking would miss it); route it to the NFC pay screen like the cold-start path.
        NfcService.setBackgroundTagListener(handleNfcData)
        EventEmitter.on(`ev_${HANDLE_RECEIVED_EVENT_TASK}_result`, handleReceivedEventTaskResult)
        EventEmitter.on(`ev_${HANDLE_CLAIM_TASK}_result`, handleClaimTaskResult)


        getInitialData()

        // Unsubscribe from the task result event on component unmount
        return () => {
            NfcService.removeBackgroundTagListener()
            EventEmitter.off(`ev_${HANDLE_RECEIVED_EVENT_TASK}_result`, handleReceivedEventTaskResult)
            EventEmitter.off(`ev_${HANDLE_CLAIM_TASK}_result`, handleClaimTaskResult)
        }

    }, [])


    const onTabChange = (tabIndex: number) => {
        // preferredUnit may point to a unit whose mints were all removed → findIndex gives -1
        if(groupedMints.length === 0 || !routes[tabIndex]) {
            return
        }

        const currentUnit = routes[tabIndex].key
        log.trace('[onTabChange] currentUnit', currentUnit)

        setCurrentUnit(currentUnit)
        setTabIndex(tabIndex)

        const preferredUnit = userSettingsStore.preferredUnit
        if(currentUnit !== preferredUnit) { // prevents db write on first load
            userSettingsStore.setPreferredUnit(currentUnit)
        }        
    }


    const handleDeeplink = async function ({url}: {url: string}) {
        try {

            const incomingData = IncomingParser.findAndExtract(url)
            await IncomingParser.navigateWithIncomingData(
                incomingData,
                navigation,
                currentUnit
            )

        } catch (e: any) {
            handleError(e)
        }
    }

    // Routes NFC data (cold launch or warm resume) to the dedicated NFC pay screen, which
    // processes the already-read payload via its own handleIncomingData.
    const handleNfcData = function (data: string) {
        // @ts-ignore
        navigation.navigate('NfcPay', {
            unit: currentUnit,
            incomingData: data,
        })
    }

    const gotoUpdate = function() {
        setIsUpdateModalVisible(false)
        //@ts-ignore
        navigation.navigate('SettingsNavigator', {
            screen: 'Update',
            params: {
                isNativeUpdateAvailable, 
                isUpdateAvailable, 
                updateDescription,
                updateSize,
                prevScreen: 'Wallet'
            }            
        })
    }
    
    const isPerformCheckRunningRef = useRef(false)

    
    const performChecks = useCallback(async () => {
        // Prevent overlapping runs when onFocus and AppState change happen together
        if (isPerformCheckRunningRef.current) {
            log.trace('[performChecks] Already running → skipping')
            return
        }

        if(!isOnlineRef.current) {
            log.trace('[isOnline] Offline → skipping performChecks')
            return
        }

        isPerformCheckRunningRef.current = true

        try {
            const nowInSec = getUnixTime(new Date())
            log.trace('[performChecks] Start', { secsFromLastMintCheck: nowInSec - lastMintCheckRef.current})

            if (nowInSec - lastMintCheckRef.current > MINT_CHECK_INTERVAL) {
                lastMintCheckRef.current = nowInSec

                // Settle operations a killed process left mid-way. The sweeps below
                // skip what these hold, so ordering between them does not matter.
                WalletTask.resolveInterruptedQueue()
                WalletTask.handleInFlightQueue()
                WalletTask.handlePendingQueue()
                await WalletTask.syncStateWithAllMintsQueueAwaitable({proofState: 'PENDING'})

                // Await claim queue to complete API call before refreshing exchange rate
                // (both may trigger token refresh, avoiding race condition)
                try {
                    await WalletTask.handleClaimQueue()
                } catch(e: any) {
                    if(isOnlineRef.current) handleError(e)
                }

                // Standing orders: sync with the server, settle open runs, pay missed pushes
                StandingOrderService.onAppOpen()

                // Refresh exchange rate after claim API call completes
                if(userSettingsStore.exchangeCurrency) {
                    walletStore.refreshExchangeRate(userSettingsStore.exchangeCurrency)
                }

                const countByStatus = Database.getTransactionsCount()
                if(countByStatus[TransactionStatus.PENDING] && countByStatus[TransactionStatus.PENDING] > 0) {
                    setPendingCount(countByStatus[TransactionStatus.PENDING] || 0)
                }
            } else {
                log.trace('[performChecks] Skipping mint server checks...')
            }
        } finally {
            isPerformCheckRunningRef.current = false
        }
    }, [])
    
    
    useFocusEffect(
        useCallback(() => {
            log.trace('[useFocusEffect] WalletScreen')
            performChecks()
        }, [performChecks])
    )

    

    useEffect(() => {

        const subscription = AppState.addEventListener('change', (nextState) => {
            if (nextState === 'background') {
                lastBackgroundTimestampRef.current = Date.now()
                return
            }

            if (nextState === 'active') {
                const timeInBackground = Date.now() - lastBackgroundTimestampRef.current
                if (timeInBackground < 1000) {  // (usually <1s for NFC)
                    log.trace('[handleAppStateChange] Ignored too short background event (could be NFC tap)', { timeInBackground })
                    return  // Ignore – this was an NFC flicker
                }

                // Real foreground – run your normal logic (e.g., unlock check, etc.)
                log.trace('[handleAppStateChange] WalletScreen active again')

                // Reconcile derivation counters from SQLite (the authority) before
                // any foreground operation can derive proofs. A background path
                // (e.g. an NWC payment processed while backgrounded) may have
                // advanced a counter in the DB; hydration is monotonic so it only
                // ever raises the in-memory value, never lowers a live one.
                mintsStore.hydrateCountersFromDatabase()

                performChecks()
                NostrClient.reconnectToRelays({
                    hasDeviceId: !!walletProfileStore.device,
                    onReconnect: () => nwcStore.listenForNwcEvents()
                }).catch(e => false)
            }
        })
    
        return () => subscription.remove()

    }, [performChecks])

  
    useFocusEffect(
        useCallback(() => {
            if (!route.params?.scannedMintUrl) {                
                return
            }

            const scannedMintUrl = route.params?.scannedMintUrl         
            addMint({scannedMintUrl})

        }, [route.params?.scannedMintUrl])
    )

    const toggleMintsModal = () => {
        setIsMintsModalVisible(previousState => !previousState)
    }


    const toggleUpdateModal = () => {
        setIsUpdateModalVisible(previousState => !previousState)
    }


    const toggleSendModal = () => {
        log.trace('[WalletScreen.toggleSendModal]')
        setIsSendModalVisible(previousState => !previousState)
    }


    const toggleReceiveModal = () => {
        setIsReceiveModalVisible(previousState => !previousState)
    }

    const addMint = async function ({scannedMintUrl = ''} = {}) {
        // necessary
        // @ts-ignore
        navigation.setParams({scannedMintUrl: undefined})       

        const newMintUrl = scannedMintUrl || defaultMintUrl
        
        log.trace('newMintUrl', newMintUrl)
        
        if (mintsStore.alreadyExists(newMintUrl)) {
            const msg = translate('walletScreen_mintExists')
            log.info(msg)
            setInfo(msg)
            return
        }

        try {
            setIsLoading(true)
            await mintsStore.addMint(newMintUrl)
        } catch (e: any) {
            handleError(e)
        } finally {
            setIsLoading(false)
        }
    }

    const gotoTokenReceive = async function () {
        toggleReceiveModal()
        // @ts-ignore
        navigation.navigate('TokenReceive', {unit: currentUnit})
    }

    const gotoPendingTransactions = function () {
        // @ts-ignore
        navigation.navigate('TransactionsNavigator', {
            screen: 'TranHistory',
            params: {
                showPending: true
            }
        }) 
    }

    const gotoProfile = function () {
        // @ts-ignore
        navigation.navigate('ContactsNavigator', {
            screen: 'Profile',
            params: {
                prevScreen: 'Wallet'
            }
        })        
    }

    const gotoMintInfo = function (mintUrl: string) {
        setIsMintsModalVisible(false)
        //@ts-ignore       
        navigation.navigate('SettingsNavigator', {
            screen: 'MintInfo',
            params: {mintUrl}            
        })
    }

    const gotoSwap = function () {
        setIsMintsModalVisible(false)
        // @ts-ignore
        navigation.navigate('Swap', {unit: currentUnit})
    }

    const gotoTopup = function (mintUrl?: string) {
        if(mintUrl) {
            setIsMintsModalVisible(false)
            // @ts-ignore
            navigation.navigate('Topup', {                        
                mintUrl,
                unit: currentUnit
            })
        } else {
            setIsReceiveModalVisible(false)
            // @ts-ignore
            navigation.navigate('Topup', {                                        
                unit: currentUnit
            })
        }
    }


    const gotoNfcPay = function () {
        setIsSendModalVisible(false)
        // @ts-ignore
        navigation.navigate('NfcPay', {                                        
            unit: currentUnit
        })       
    }


    const gotoPay = function (mintUrl?: string) {
        log.trace({mintUrl})
        if(mintUrl) {
            setIsMintsModalVisible(false)
            // @ts-ignore
            navigation.navigate('Pay', {
                mintUrl,
                unit: currentUnit
            })
        } else {
            setIsSendModalVisible(false)
            // @ts-ignore
            navigation.navigate('Pay', {                                        
                unit: currentUnit
            })
        }        
    }


    const gotoSend = function () {
        // log.trace('[gotoSend]', {currentUnit})
        setIsSendModalVisible(false)
        // @ts-ignore
        navigation.navigate('Send', {                                        
            unit: currentUnit
        })
    }

    const handleError = function (e: AppError) {
      setIsLoading(false)
      setError(e)
    }

    // Theme colors and derived state - declared before render functions that use them
    const headerBg = useThemeColor('header')
    const balances = proofsStore.balances
    const screenBg = useThemeColor('background')
    const mainButtonIcon = useThemeColor('mainButtonIcon')
    const mainButtonColor = useThemeColor('card')
    const label = useThemeColor('textDim')
    const headerTitleColor = useThemeColor('headerTitle')

    const isNwcVisible = nwcStore.all.some(c => c.remainingDailyLimit !== c.dailyLimit)
    const nwcCardsData = nwcStore.all.filter(c => c.remainingDailyLimit !== c.dailyLimit)
    // True whenever the band below the transactions card renders an NWC card
    // (in dev the preview stub always does), so the transactions list gives up
    // a row to leave the band enough vertical space.
    const isNwcBandVisible = __DEV__ || isNwcVisible

    const renderUnitTabs = function ({ route }: { route: { key: string } }) {
        const unitMints = groupedMints.find((mintUnit) => mintUnit.unit === route.key)

        if (unitMints?.mints && unitMints?.mints.length > 0) {
            const unitBalance = balances.unitBalances.find((balance) => balance.unit === unitMints.unit)
            log.trace('[renderUnitTabs]', {unitBalance})

            if(unitBalance) {
                // Drop the oldest row while NWC card(s) occupy the band below.
                const recentTransactions = isNwcBandVisible
                    ? transactionsStore.getRecentByUnit(unitMints.unit).slice(0, 2)
                    : transactionsStore.getRecentByUnit(unitMints.unit)

                return (
                    <View
                        onLayout={(e) => {
                            // Report the active tab's natural content height (the
                            // height stays correct even while visually clipped) so
                            // the TabView can be sized to fit it exactly.
                            if (route.key === routes[tabIndex]?.key) {
                                const h = e.nativeEvent.layout.height
                                setTabSceneHeight(prev => (Math.abs(prev - h) > 1 ? h : prev))
                            }
                        }}
                    >
                        <View style={[
                            $headerContainer, {
                                backgroundColor: headerBg,
                            }
                        ]}>
                            <UnitBalanceBlock
                                unitBalance={unitBalance}
                            />
                            <Pressable
                                onPress={toggleMintsModal}
                            >
                                <MintsByUnitSummary
                                    mintsByUnit={unitMints}
                                    navigation={navigation}
                                />
                            </Pressable>
                        </View>
                        <View style={$tabContainer}>
                            {recentTransactions.length > 0 ? (
                                <Card
                                    ContentComponent={
                                        <FlatList
                                            data={recentTransactions}
                                            extraData={recentTransactions.map(t => `${t.id}-${t.status}`).join(',')}
                                            keyExtractor={(item) => String(item.id)}
                                            renderItem={({item, index}) => (
                                                <TransactionListItem
                                                    key={item.id}
                                                    transaction={item}
                                                    isFirst={index === 0}
                                                    isTimeAgoVisible={true}
                                                />
                                            )}
                                        />
                                    }
                                    style={[$card, {paddingVertical: spacing.extraSmall}]}
                                />
                            ) : (
                                <Card                                
                                    ContentComponent={
                                        <ListItem 
                                            leftIcon='faArrowTurnDown'
                                            leftIconColor={colors.palette.green400}
                                            tx='walletScreen_startByFunding'
                                            textStyle={{fontSize: moderateScale(14)}}
                                            RightComponent={
                                                <View style={$rightContainer}>
                                                    <Button 
                                                        preset='secondary'
                                                        text={`Topup`}
                                                        onPress={() => gotoTopup()}
                                                    />
                                                </View>
                                            }
                                        />
                                    }                                
                                    style={[$card, {paddingTop: spacing.extraSmall, minHeight: 80}]}
                                />
                            )}
                        </View>
                    </View>
                )
            }
        }
        return null
    }

    const tabWidth = moderateScale(82)

    const renderTabBar = useCallback((props: any) => {
        return(
            <View
                style={{backgroundColor: headerBg, marginTop: -spacing.small}}
                onLayout={(e) => {
                    const h = e.nativeEvent.layout.height
                    setTabBarHeight(prev => (Math.abs(prev - h) > 1 ? h : prev))
                }}
            >
                <SegmentedTabBar
                    {...props}
                    segmentWidth={tabWidth}
                    renderItem={({ route, focused }) => (
                        <CurrencySign
                            mintUnit={route.key as MintUnit}
                            textStyle={{color: 'white', opacity: focused ? 1 : 0.6}}
                            //containerStyle={{paddingVertical: spacing.extraSmall}}
                        />
                    )}
                />
            </View>
        )
    }, [headerBg, routes.length, tabWidth])


    const HeaderTitle = function (props: any) {
        if (!isOnline) {
            return (
                <Text
                    tx="commonOffline"
                    style={$warning}
                    size="xxs"
                />
            )
        }
    
        if (headerTitle.length > 0) {
            const styleMap: Record<string, any> = {
                error: $error,
                success: $success,
                warning: $warning,
            }
    
            const style = styleMap[headerStyle] || undefined
    
            return (
                <Text
                    text={headerTitle}
                    style={[style, $headerTitle]}
                    size="xxs"
                />
            )
        }
    
        return undefined
    }

    // When the leftover band (measured) can't fit a full-height NWC card plus its
    // gaps, fall back to a compact card: the blank space between the "spent today"
    // label and the amount is collapsed and the card padding is tightened, so the
    // card shrinks to fit instead of overflowing up into the transactions card's
    // shadow. The label and amount themselves are kept intact.
    const nwcAvailableHeight = nwcBandHeight - NWC_BAND_TOP_GAP - NWC_BAND_BOTTOM_GAP
    const isNwcCompact = nwcBandHeight > 0 && nwcAvailableHeight < NWC_CARD_FULL_HEIGHT

    const renderNwcCard = (name: string, spentAmount: number) => (
        <Card
            HeadingComponent={<Text text={name} size='xs'/>}
            ContentComponent={
                <>
                <Text tx='walletScreen_spentToday' size='xxs' preset='formHelper' style={{color: label, overflow: 'hidden'}}/>
                <CurrencyAmount
                    amount={spentAmount}
                    currencyCode={CurrencyCode.SAT}
                    containerStyle={{marginLeft: -spacing.tiny, marginTop: isNwcCompact ? spacing.tiny : spacing.small}}
                    size='medium'
                />
                </>
            }
            //style={isNwcCompact ? [$nwcCard, $nwcCardCompact] : $nwcCard}
            style={$nwcCardCompact}
        />
    )

    // Size the TabView to the measured tab bar + active scene content so it hugs
    // the transactions card (the tab bar's negative top margin overlaps the
    // header by spacing.small). CARD_SHADOW_ALLOWANCE keeps the pager tall enough
    // below the card for its drop shadow to fully fade instead of being clipped
    // into a hard line. Falls back to a generous height until measured, which
    // never clips. All space beyond this goes to the centered NWC band.
    const tabViewHeight = tabSceneHeight > 0 && tabBarHeight > 0
        ? tabSceneHeight + tabBarHeight - spacing.small + CARD_SHADOW_ALLOWANCE
        : spacing.screenHeight * 0.5

    return (        
      <Screen contentContainerStyle={$screen} preset='fixed'>
            <Header
                //style={{borderBottomWidth: 2, borderBottomColor: 'white'}}
                LeftActionComponent={<LeftProfileHeader 
                    gotoProfile={gotoProfile}
                    isAvatarVisible={false}
                />}                
                TitleActionComponent={<HeaderTitle />}               
                RightActionComponent={
                <View style={{justifyContent: 'flex-end', flexDirection: 'row', alignItems: 'center'}}>
                    {pendingCount > 0 && (
                        <Pressable 
                            style={{flexDirection: 'row', alignItems:'center', marginRight: spacing.small}}
                            onPress={gotoPendingTransactions}
                        >
                            <Icon icon='faClock' color={headerTitleColor}/>
                            <Text text={`${pendingCount}`} style={{color: headerTitleColor}} />
                        </Pressable>
                    )}
                    <Pressable 
                            style={{paddingRight: spacing.large}}
                            // left slop stays within the pending badge's marginRight so it never steals its taps
                            hitSlop={{top: spacing.medium, bottom: spacing.medium, left: spacing.small}}
                            onPress={gotoNfcPay}
                    >
                        <SvgXml
                            width={spacing.medium}
                            height={spacing.medium}
                            xml={NfcIcon}
                            stroke={headerTitleColor}
                            fill={headerTitleColor}
                        />
                    </Pressable>
                </View>
                }                
            />
            {groupedMints.length > 0 && ( 
                                           
                <View style={[$tabView, {height: tabViewHeight}]}>
                    <TabView
                        renderTabBar={renderTabBar}
                        navigationState={{ index: tabIndex, routes }}
                        renderScene={renderUnitTabs}
                        onIndexChange={onTabChange}
                        initialLayout={{ width: spacing.screenWidth }}
                    />
                </View>
                
            )}
            {/* Flexible band between the transactions card and the bottom buttons.
                It absorbs all leftover vertical space and keeps the NWC card(s)
                vertically centered, so the gap above (to the card) and below
                (to the Scan button) stays even. The TabView no longer grows into
                this space, so the transactions card is never clipped. */}
            <View
                style={$middleContainer}
                onLayout={(e) => {
                    const h = e.nativeEvent.layout.height
                    setNwcBandHeight(prev => (Math.abs(prev - h) > 1 ? h : prev))
                }}
            >
                {/* Stub to preview the NWC card UI in the simulator (NWC unavailable there). */}
                {__DEV__ && (
                    <View style={$nwcContainer}>
                        {renderNwcCard('Wisp', 100)}
                    </View>
                )}
                {isNwcVisible && (
                    <View style={$nwcContainer}>
                        <FlatList
                            data={nwcCardsData}
                            horizontal={true}
                            showsHorizontalScrollIndicator={false}
                            renderItem={({item, index}) => (
                                renderNwcCard(item.name, item.dailyLimit - item.remainingDailyLimit)
                            )}
                        />
                    </View>
                )}
            </View>
            <View style={[$bottomContainer]}>                               
                <View style={$buttonContainer}>
                    <Button
                        LeftAccessory={() => (
                            <Icon
                                icon='faArrowUp'
                                size={spacing.medium}
                                color={mainButtonIcon}                                
                            />
                        )}
                        onPress={toggleSendModal}                        
                        style={[{backgroundColor: mainButtonColor, borderWidth: 1, borderColor: screenBg}, $buttonSend]}
                        //textStyle={{marginRight: spacing.tiny}}
                        preset='secondary'
                        tx='payCommon_send'
                    />             
                    <Button
                        RightAccessory={() => (
                            <Icon
                                icon='faArrowDown'
                                size={spacing.medium}
                                color={mainButtonIcon}
                                containerStyle={{paddingLeft: spacing.tiny}}                               
                            />
                        )}
                        onPress={toggleReceiveModal}
                        tx='payCommon_receive'
                        style={[{backgroundColor: mainButtonColor, borderWidth: 1, borderColor: screenBg, borderLeftWidth: 0}, $buttonReceive]}
                        textStyle={{marginLeft: spacing.tiny}}
                        preset='secondary'
                    /> 
                </View>
            </View>
            {info && <InfoModal message={info} />}
            {error && <ErrorModal error={error} />}
            {isLoading && <Loading />}

        <BottomModal
            isVisible={isUpdateModalVisible ? true : false}
            // style={{alignItems: 'stretch'}}
            ContentComponent={        
            <ListItem
                LeftComponent={
                    <View style={{marginRight: spacing.medium}}>                        
                        <FastImage 
                            source={{uri: 'https://minibits.cash/icon-192.png'}}
                            style={{width: 40, height: 40}}
                        />
                    </View>
                }
                tx="updateModal_title"
                subTx="updateModal_desc"
                onPress={gotoUpdate}
            />
            }
            onBackButtonPress={toggleUpdateModal}
            onBackdropPress={toggleUpdateModal}
        />
        <BottomModal
            isVisible={isMintsModalVisible ? true : false}
            // style={{alignItems: 'stretch'}}
            ContentComponent={        
                <MintsByUnitList                                    
                    mintsByUnit={groupedMints}
                    currentUnit={currentUnit}
                    onTopup={gotoTopup}
                    onPay={gotoPay}                    
                    onMintInfo={gotoMintInfo}
                    onSwap={gotoSwap}
                    isSwapVisible={mintsStore.mintCount > 1 || (mintsStore.allMints[0]?.units.length ?? 0) > 1}
                />
            }
            onBackButtonPress={toggleMintsModal}
            onBackdropPress={toggleMintsModal}
        />
        {/*
          The verb lives in the sheet heading, so the rows are plain nouns: the two
          options then read as a genuine either/or (which layer does the money move
          on?) rather than repeating "Send"/"Receive" twice. Descriptions carry the
          criteria a user actually decides on — speed and cost — instead of protocol
          vocabulary.

          Neither row commits to a rail. Paying resolves the rail from whatever the
          user pastes (invoice / LN address / onchain address); topping up asks in
          TopupScreen, where the mint and unit are known and unsupported methods can
          be hidden. So the user is never made to pick a rail uninformed.
        */}
        <BottomModal
          isVisible={isSendModalVisible ? true : false}
          //style={{alignItems: 'stretch'}}
          headingTx="payCommon_send"
          headingStyle={{textAlign: 'center'}}
          ContentComponent={
            <>
            <ListItem
                leftIcon='faMoneyBill1'
                tx="walletScreen_optionEcash"
                subTx="walletScreen_optionEcashSendDesc"
                onPress={gotoSend}
                bottomSeparator={true}
            />
            <ListItem
                leftIcon='faBitcoin'
                tx="walletScreen_optionBitcoin"
                subTx="walletScreen_optionBitcoinSendDesc"
                onPress={() => gotoPay()}
                //bottomSeparator={true}
            />
            {/*<ListItem
                leftIcon='faNfcSymbol'
                text="Pay with NFC"
                subText="Tap NFC-enabled wallet or POS to pay"
                onPress={() => gotoNfcPay()}
            />*/}
            </>
          }
          onBackButtonPress={toggleSendModal}
          onBackdropPress={toggleSendModal}
        />
        <BottomModal
          isVisible={isReceiveModalVisible ? true : false}
          // style={{alignItems: 'stretch'}}
          headingStyle={{textAlign: 'center'}}
          headingTx="payCommon_receive"
          ContentComponent={
            <>
            <ListItem
                leftIcon='faMoneyBill1'
                tx="walletScreen_optionEcash"
                subTx="walletScreen_optionEcashReceiveDesc"
                onPress={gotoTokenReceive}
                bottomSeparator={true}
            />
            <ListItem
                leftIcon='faBitcoin'
                tx='walletScreen_optionBitcoin'
                subTx="walletScreen_optionBitcoinReceiveDesc"
                onPress={() => gotoTopup()}
            />
            </>
          }
          onBackButtonPress={toggleReceiveModal}
          onBackdropPress={toggleReceiveModal}
        />

      </Screen>
    )
  },
)


const UnitBalanceBlock = observer(function (props: {
    unitBalance: UnitBalance
}) {    
    const {walletStore, userSettingsStore} = useStores()    
    const convertedBalanceColor = useThemeColor('headerSubTitle')    
    const {unitBalance} = props
    const headerTitle = useThemeColor('headerTitle')
    const balanceColor = headerTitle
    
    const getConvertedBalance = function () {
        return convertToFromSats(
            unitBalance.unitBalance, 
            MintUnitCurrencyPairs[unitBalance.unit], 
            walletStore.exchangeRate!
        )
    }

    return (
        <>
            <CurrencyAmount
                amount={unitBalance.unitBalance || 0}                
                mintUnit={unitBalance.unit}
                symbolStyle={{display: 'none'}}
                amountStyle={[$unitBalance, {color: balanceColor}]}
                //containerStyle={{marginTop: spacing.small}}
            />
            <>            
            {walletStore.exchangeRate 
            && (userSettingsStore.exchangeCurrency === getCurrency(unitBalance.unit).code || unitBalance.unit === 'sat')            
            && ( 
                <CurrencyAmount
                    amount={getConvertedBalance() ?? 0}
                    currencyCode={unitBalance.unit === 'sat' ? userSettingsStore.exchangeCurrency : CurrencyCode.SAT}
                    symbolStyle={{color: convertedBalanceColor}}
                    amountStyle={{color: convertedBalanceColor}}                        
                    size='small'
                    containerStyle={{marginVertical: -spacing.tiny}}             
                />
            )}
            </>
        </>
    )
})


const MintsByUnitSummary = observer(function (props: {
    mintsByUnit: MintsByUnit    
    navigation: any
}) {
    const {
        mintsStore, 
        proofsStore, 
    } = useStores()    
      
    const [selectedMint, setSelectedMint] = useState<Mint | undefined>(undefined)

    useEffect(() => {        
        const setSelected  = async () => {            
            const balance = proofsStore.getMintBalanceWithMaxBalance(props.mintsByUnit.unit)
            
            if(!balance) return

            const mint = mintsStore.findByUrl(balance?.mintUrl)            
            setSelectedMint(mint)
        }       
        
        setSelected()
        return () => {}
    }, [])
    
    const {mintsByUnit} = props
    const mintsCountText = translate('walletScreen_andOtherMints', {count: mintsByUnit.mints.length - 1})

    return (
        <View style={{flexDirection: 'row', alignItems: 'center'}}>
            <View
                style={{
                    marginEnd: spacing.small,                    
                    flex: 0,
                    borderRadius: spacing.small,
                    padding: spacing.extraSmall,
                    backgroundColor: getMintColor(mintsByUnit.unit)
                }}
            >
                <SvgXml 
                    width={spacing.medium} 
                    height={spacing.medium} 
                    xml={MintIcon}
                    fill='white'
                />
            </View>
            <Text size='xs' style={{color: 'white'}} text={`${selectedMint?.shortname} ${mintsByUnit.mints.length > 1 ? mintsCountText : ''}`}/>
        </View>
    )
})


const MintsByUnitList = observer(function (props: {
    mintsByUnit: MintsByUnit[]
    currentUnit: MintUnit    
    onTopup: Function
    onPay: Function    
    onMintInfo: Function    
    onSwap: Function
    isSwapVisible: boolean
}) {
    
    const [selectedMintUrl, setSelectedMintUrl] = useState<string | undefined>(undefined)

    const onSelectedMint = function (mintUrl: string) {
        if (selectedMintUrl && selectedMintUrl === mintUrl) {            
            if(Platform.OS === 'android') {
                LayoutAnimation.easeInEaseOut()
            }
            setSelectedMintUrl(undefined)
            return
        }

        if(Platform.OS === 'android') {
            LayoutAnimation.easeInEaseOut()
        }
        setSelectedMintUrl(mintUrl)        
    }
        
    const color = useThemeColor('textDim')
    const balanceColor = useThemeColor('amount')
    const {mintsByUnit} = props
    const mintsByUnitCurrent = mintsByUnit.find((mintUnit) => mintUnit.unit === props.currentUnit)

    return (
        <>
            {mintsByUnitCurrent!.mints.map((mint: Mint, index: number) => (
                <View key={mint.mintUrl}>
                <ListItem                        
                    text={mint.shortname}
                    subText={mint.hostname}                    
                    LeftComponent={
                        <View
                            style={{
                                marginEnd: spacing.small,
                                flex: 0,
                                borderRadius: spacing.small,
                                padding: spacing.extraSmall,
                                backgroundColor: getMintColor(mintsByUnitCurrent!.unit)
                            }}
                        >
                            <SvgXml 
                                width={spacing.medium} 
                                height={spacing.medium} 
                                xml={MintIcon}
                                fill='white'
                            />
                        </View>
                    }
                    RightComponent={
                        <CurrencyAmount 
                            amount={mint.balances?.balances[mintsByUnitCurrent!.unit] || 0}
                            mintUnit={mintsByUnitCurrent!.unit}
                            size='medium'
                        />                    
                    }
                    //topSeparator={true}
                    style={$item}
                    onPress={() => onSelectedMint(mint.mintUrl)}
                    topSeparator={index > 0 ? true : false}
                />
                {selectedMintUrl === mint.mintUrl &&  (
                    <View style={{flexDirection: 'row', marginBottom: spacing.small, justifyContent: 'flex-start'}}>
                        <Button
                            tx="walletScreen_topup"
                            LeftAccessory={() => (
                                <Icon
                                icon='faPlus'
                                color={color}
                                size={spacing.small}                  
                                />
                            )}
                            preset='secondary'
                            textStyle={{fontSize: 14, color}}
                            onPress={() => props.onTopup(mint.mintUrl)}
                            style={{
                                minHeight: verticalScale(40), 
                                paddingVertical: verticalScale(spacing.tiny),
                                marginRight: spacing.small
                            }}                    
                        />
                        <Button
                            tx="walletScreen_pay"
                            LeftAccessory={() => (
                                <Icon
                                icon='faBolt'
                                color={color}
                                size={spacing.small}                  
                                />
                            )}
                            textStyle={{fontSize: 14, color}}
                            preset='secondary'
                            onPress={() => props.onPay(mint.mintUrl)}
                            style={{
                                minHeight: verticalScale(40), 
                                paddingVertical: verticalScale(spacing.tiny),
                                marginRight: spacing.small
                            }}                    
                        />
                        <Button
                            tx="wallerScreen_mintButton"
                            LeftAccessory={() => (
                                <View style={{marginHorizontal: spacing.extraSmall}}>
                                    <SvgXml 
                                        width={spacing.small} 
                                        height={spacing.small} 
                                        xml={MintIcon}
                                        fill={color}
                                    />
                                </View>
                            )}
                            textStyle={{fontSize: 14, color}}
                            preset='secondary'
                            onPress={() => props.onMintInfo(mint.mintUrl)}
                            style={{
                                minHeight: verticalScale(40), 
                                paddingVertical: verticalScale(spacing.tiny),
                                marginRight: spacing.small
                            }}                    
                        />
                    </View>
                )}
                </View>
            ))}
            {props.isSwapVisible && (
            <Button
                tx="walletScreen_swapFunds"
                LeftAccessory={() => (
                    <Icon icon='faArrowRightArrowLeft' color={color} size={spacing.small} />
                )}
                preset='secondary'
                textStyle={{fontSize: 14, color}}
                onPress={() => props.onSwap()}
                style={{alignSelf: 'center', marginTop: spacing.small}}
            />
            )}
        </>
    )
})


export const getMintColor = function (unit: MintUnit) {
    if (unit === 'sat' || unit === 'msat' || unit === 'btc') {
        return colors.palette.orange600
    }

    if (unit === 'eur') {
        return colors.palette.blue600
    }

    if (unit === 'usd') {
        return colors.palette.green400
    }
}


const $screen: ViewStyle = {
   
}

// The transactions card is pulled up over the header container: $tabContainer
// shifts up by CARD_PULL_UP and pads the card back down by spacing.small, so the
// card's top edge ends up HEADER_CARD_OVERLAP above the header's bottom edge.
const CARD_PULL_UP = spacing.extraLarge * 1.5
const HEADER_CARD_OVERLAP = CARD_PULL_UP - spacing.small

// Whitespace that sits above the balance digits but belongs to no visible
// element: the tab bar track's own bottom margin (SegmentedTabBar $track,
// marginVertical: spacing.small) plus CurrencyAmount's wrapper padding
// (spacing.tiny). Nothing similar pads the bottom of the block - the mint chip's
// padding is filled with the mint color - so centering on the raw boxes reads as
// top-heavy. Padding the bottom by the same amount shifts the content up until
// the two gaps look even.
const HEADER_TOP_SLACK = spacing.small + spacing.tiny

const $headerContainer: TextStyle = {
    alignItems: 'center',
    // Reserving the overlap as padding makes the visible box end exactly at the
    // card's top edge, so centering leaves the same gap above the balance block
    // (to the unit tab bar) as below it (to the transactions card).
    justifyContent: 'center',
    paddingBottom: HEADER_CARD_OVERLAP + HEADER_TOP_SLACK,
    height: spacing.screenHeight * 0.28,
}

const $tabContainer: TextStyle = {
    marginTop: -CARD_PULL_UP,
    paddingTop: spacing.small,
    // borderWidth: 1,
    // borderColor: 'green',
}


const $rightContainer: ViewStyle = {
    padding: spacing.extraSmall,
    alignSelf: 'center',
    marginLeft: spacing.small,
}

const $card: ViewStyle = {    
    //marginBottom: spacing.small,
    marginHorizontal: spacing.extraSmall,    
}


const $unitBalance: TextStyle = {
    fontSize: verticalScale(56),
    lineHeight: verticalScale(56),
    fontFamily: typography.primary?.bold,
    fontWeight: 'bold', // android
    //borderWidth: 1,
}


const $item: ViewStyle = {
  marginHorizontal: spacing.micro,
}


// Bounds the TabView so it hugs the header + transactions card unit instead of
// greedily filling all remaining space (which clipped the card when anything was
// placed below it). The actual height is measured and applied inline; flexShrink
// is disabled so the column never squeezes it back down and re-clips the card.
// Extra height below the transactions card so its drop shadow (offset 10 +
// radius 8) fully fades within the pager instead of being clipped into a hard
// line at the TabView's bottom edge. Not vertical-scaled: the shadow offset and
// radius in Card are raw px.
const CARD_SHADOW_ALLOWANCE = 20

const $tabView: ViewStyle = {
    flexGrow: 0,
    flexShrink: 0,
    // borderWidth: 1,
    // borderColor: 'red',
    marginBottom: 0,
    paddingBottom: 0,
}

// Flexible band that takes the space left between the TabView and the buttons.
// The top gap must clear the transactions card's drop shadow (offset 10 +
// radius 8 ≈ 18px), otherwise on shorter/wider screens the NWC card gets pushed
// up under the shadow. The bottom gap keeps the card off the Scan button.
const NWC_BAND_TOP_GAP = 0
const NWC_BAND_BOTTOM_GAP = spacing.small

const $middleContainer: ViewStyle = {
    flex: 1,
    //justifyContent: 'flex-start',
    //paddingTop: NWC_BAND_TOP_GAP,
    paddingBottom: NWC_BAND_BOTTOM_GAP,
    //borderWidth: 1,
}

const $nwcContainer: ViewStyle = {
    flexShrink: 1,
    paddingHorizontal: spacing.extraSmall,
    //borderWidth: 1,
    //borderColor: 'red',
}

const $nwcCard: ViewStyle = {
    paddingTop: spacing.extraSmall,
    width: spacing.screenWidth * 0.28,
    marginRight: spacing.small,
    //marginBottom: 0,
}

// Approx. natural height of a full NWC card (heading + label + gap + amount +
// padding). Below this available height the band switches to the compact card.
const NWC_CARD_FULL_HEIGHT = verticalScale(84)

// Compact NWC card: tighter vertical padding and a lower minHeight floor so the
// card can shrink when the band is squeezed on shorter/wider screens. Combined
// with the collapsed label→amount gap in renderNwcCard.
const $nwcCardCompact: ViewStyle = {
    width: spacing.screenWidth * 0.28,
    marginRight: spacing.small,
    minHeight: verticalScale(48),
    paddingTop: spacing.extraSmall,
}

const $bottomContainer: ViewStyle = {
  justifyContent: 'flex-end',
  paddingHorizontal: spacing.extraSmall,
  // marginTop: spacing.small,
  marginBottom: 0
}

const $buttonContainer: ViewStyle = {    
    flexDirection: 'row',    
    justifyContent: 'center',
    alignItems: 'center',    
}

// The two buttons meet to form one pill: outer edges fully rounded, inner edges
// square. They used to overlap by 40pt so the Scan circle could straddle the seam;
// now that Scan lives in the tab bar, the overlap only clipped the Send label.
const $buttonSend: ViewStyle = {
  borderTopLeftRadius: verticalScale(30),
  borderBottomLeftRadius: verticalScale(30),
  borderTopRightRadius: 0,
  borderBottomRightRadius: 0,
  width: verticalScale(130),
  height: verticalScale(55),
}

const $buttonReceive: ViewStyle = {
  borderTopLeftRadius: 0,
  borderBottomLeftRadius: 0,
  borderTopRightRadius: verticalScale(30),
  borderBottomRightRadius: verticalScale(30),
  width: verticalScale(130),
  height: verticalScale(55),
}

const $headerTitle: TextStyle = {
    paddingHorizontal: spacing.small,
    borderRadius: spacing.tiny,
    alignSelf: 'center',
    marginVertical: spacing.small,
    lineHeight: spacing.medium,
    color: 'white'
}

const $warning: TextStyle = {
    backgroundColor: colors.palette.orange400,
    borderRadius: spacing.extraSmall,
    paddingHorizontal: spacing.tiny,
}

const $error: TextStyle = {
    backgroundColor: colors.palette.angry300,
}

const $success: TextStyle = {
    backgroundColor: colors.palette.success200,
}
