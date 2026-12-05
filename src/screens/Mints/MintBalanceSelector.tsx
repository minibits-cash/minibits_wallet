import React, { useEffect, useState } from "react"
import { FlatList, Keyboard, LayoutAnimation, Platform, Pressable, View, ViewStyle } from "react-native"
import { observer } from "mobx-react-lite"
import { Button, Card, Icon, IconTypes} from "../../components"
import { spacing, useThemeColor } from "../../theme"
import { Mint, MintBalance } from "../../models/Mint"
import { MintUnit } from "../../services/wallet/currency"

import { useStores } from "../../models"
import { log } from "../../services"
import { MintListItem } from "./MintListItem"
import { translate } from "../../i18n"

export const MintBalanceSelector = observer(function (props: {
    mintBalances: MintBalance[]
    selectedMintBalance?: MintBalance
    unit: MintUnit
    title?: string
    confirmTitle?: string
    confirmIcon?: IconTypes
    secondaryConfirmTitle?: string
    secondaryConfirmIcon?: IconTypes
    cancelIcon?: IconTypes
    collapsible?: boolean
    /**
     * Which capability a mint needs to be usable here. Mints that lack it are
     * listed but disabled, with `unsupportedReason` shown in place of the hostname
     * — a mint silently missing from the list is more confusing than one that says
     * why it cannot be used.
     *
     * Omit to disable no mint (the caller does not care about capability).
     */
    requiredCapability?: (mint: Mint) => boolean
    unsupportedReason?: string
    /**
     * Unit to show each row's balance in. Defaults to `unit`. For lists that span
     * units (e.g. swap destination), where a mint may not hold `unit` at all.
     */
    rowUnit?: (balance: MintBalance) => MintUnit
    style?: ViewStyle
    /** Rendered inside the card, below the list — content that belongs to the selection. */
    BottomComponent?: React.ReactNode
    onMintBalanceSelect: any
    onSecondaryMintBalanceSelect?: any
    onCancel?: any
    onMintBalanceConfirm?: any
  }) {

    const collapsible = props.collapsible === false ? false : true // default true
    const {mintsStore} = useStores()
    const [isKeyboardVisible, setIsKeyboardVisible] = useState(false)
    const [allVisible, setAllVisible] = useState<boolean>(collapsible ? false : true)
    // log.trace('[MintBalanceSelector]', props.selectedMintBalance.mintUrl)
  
    useEffect(() => {
      const keyboardDidShowListener = Keyboard.addListener(
        'keyboardDidShow',
        () => {
          if(Platform.OS === 'android') {
            LayoutAnimation.easeInEaseOut()
          }
          setIsKeyboardVisible(true);
        }
      );
      const keyboardDidHideListener = Keyboard.addListener(
        'keyboardDidHide',
        () => {
          if(Platform.OS === 'android') {
            LayoutAnimation.easeInEaseOut()
          }
          setIsKeyboardVisible(false);
        }
      );
  
      // Clean up listeners
      return () => {
        keyboardDidShowListener.remove();
        keyboardDidHideListener.remove();
      };
    }, [])

    useEffect(() => {    
      if(!props.selectedMintBalance) {
        LayoutAnimation.easeInEaseOut()        
        setAllVisible(true)
      }
    }, [])
  
    const toggleAllVisible = function () {
      LayoutAnimation.easeInEaseOut()
      setAllVisible(!allVisible)
    }
  
    const onMintSelect = function (balance: MintBalance) {
      log.trace('onMintBalanceSelect', balance.mintUrl)
      // Picking a mint is the end of browsing the list — fold it back to the selection.
      if (collapsible && allVisible) {
        // Not on iOS: a layout animation committed while the tapped row's TouchableOpacity
        // is still fading back from its pressed state freezes it dimmed (same as
        // WalletScreen's mint list, c39bdb7).
        if (Platform.OS === 'android') {
          LayoutAnimation.easeInEaseOut()
        }
        setAllVisible(false)
      }
      return props.onMintBalanceSelect(balance)
    }
    
    
    const secondaryIconColor = useThemeColor("textDim")
  
    return (
      <View style={[{flex: 1}, props.style]}>
        <Card
          style={props.mintBalances.length > 1 && collapsible ? [$card, {paddingTop: spacing.extraSmall}] : [$card, {paddingVertical: spacing.extraSmall}]}
          label={props.title}                    
          ContentComponent={
            <>
              <FlatList<MintBalance>
                  data={props.mintBalances}
                  renderItem={({ item, index }) => {
                      // Collapsed: render nothing for unselected rows. display:'none' only reached
                      // the row's inner touchable, so each hidden row still kept its container
                      // padding and pushed a lower-ordered selection further down.
                      if (!allVisible && collapsible && props.selectedMintBalance && props.selectedMintBalance.mintUrl !== item.mintUrl) {
                        return null
                      }
                      const mint = mintsStore.findByUrl(item.mintUrl)!
                      const isDisabled = props.requiredCapability
                        ? !props.requiredCapability(mint)
                        : false

                      return(
                          <MintListItem
                              key={item.mintUrl}
                              mint={mint}
                              mintBalance={item}
                              selectedUnit={props.rowUnit ? props.rowUnit(item) : props.unit}
                              onMintSelect={() => onMintSelect(item)}
                              isSelectable={true}
                              isSelected={!!props.selectedMintBalance ? props.selectedMintBalance.mintUrl === item.mintUrl : false}
                              isDisabled={isDisabled}
                              disabledReason={props.unsupportedReason}
                              separator={index === 0 || allVisible === false ? undefined : 'top'}
                          />
                      )
                  }}
                  keyExtractor={(item) => item.mintUrl} 
                  style={{ flexGrow: 0, maxHeight: spacing.screenHeight * 0.35 }}
                  ListFooterComponent={props.mintBalances.length > 1 && collapsible ? (
                    <Pressable
                      onPress={toggleAllVisible}
                      hitSlop={spacing.small}
                      accessibilityRole='button'
                      accessibilityLabel={translate(allVisible ? 'commonHideMore' : 'commonShowMore')}
                      style={$toggle}
                    >
                      <Icon icon={allVisible ? 'faChevronUp' : 'faChevronDown'} color={secondaryIconColor} size={12} />
                    </Pressable>
                  ) : undefined}
              /> 
              {props.BottomComponent}
            </>
          }
        />
        {(props.confirmTitle || props.secondaryConfirmTitle || props.onCancel) && (
          <View style={$bottomContainer}>
            {!isKeyboardVisible && (
            <View style={[$buttonContainer, {marginTop: spacing.large}]}>

                {props.secondaryConfirmTitle && props.onSecondaryMintBalanceSelect && (
                  <Button
                    text={props.secondaryConfirmTitle}
                    LeftAccessory={props.secondaryConfirmIcon ? () => (
                      <Icon icon={props.secondaryConfirmIcon!} color={secondaryIconColor} size={spacing.medium}/>
                    ) : undefined}
                    preset="secondary"
                    onPress={props.onSecondaryMintBalanceSelect}
                    style={{marginRight: spacing.medium}}
                  />
                )}
                {props.confirmTitle && props.onMintBalanceConfirm && (
                  <Button
                    text={props.confirmTitle}
                    LeftAccessory={() =>
                      <Icon icon={props.confirmIcon ? props.confirmIcon : 'faCheckCircle'} color="white" size={spacing.medium}/>
                    }
                    onPress={props.onMintBalanceConfirm}
                    style={{marginRight: spacing.medium}}
                  />
                )}

                {props.onCancel && (
                  <Button
                    preset="secondary"
                    // Only pass LeftAccessory when there is an icon to show. An
                    // always-present accessory that renders null still trips the
                    // Button's paddingLeft reduction, clipping the label's left pad.
                    LeftAccessory={props.cancelIcon ? () => (
                      <Icon icon={props.cancelIcon!} color={secondaryIconColor} size={spacing.medium}/>
                    ) : undefined}
                    tx={'commonCancel'}
                    onPress={props.onCancel}
                  />
                )}
            </View>
            )}
          </View>
        )}
      </View>
    )
  })


  const $toggle: ViewStyle = {
    alignItems: 'center',
    paddingTop: spacing.tiny,
    paddingBottom: spacing.extraSmall,
  }

  const $card: ViewStyle = {
    marginBottom: spacing.small,
    paddingVertical: 0,
  }
  
  
 
  const $buttonContainer: ViewStyle = {
    flexDirection: 'row',
    alignSelf: 'center',
  }
  
 
  const $bottomContainer: ViewStyle = {
      // position: 'absolute',
      bottom: 0,
      left: 0,
      right: 0,
      flex: 1,
      justifyContent: 'flex-end',
      marginBottom: spacing.medium,
      alignSelf: 'stretch',
      // opacity: 0,
    }