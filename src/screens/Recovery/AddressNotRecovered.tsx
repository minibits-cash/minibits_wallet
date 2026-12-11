import React, { useEffect, useRef, useState } from 'react'
import { View, ViewStyle } from 'react-native'
import { useNavigation } from '@react-navigation/native'
import { BottomModal, Button, Loading } from '../../components'
import { log, WalletTask } from '../../services'
import { colors, spacing, useThemeColor } from '../../theme'
import { translate } from '../../i18n'
import { ResultModalInfo } from '../Wallet/ResultModalInfo'

/**
 * End of a recovery that restored the ecash but could not take over the profile, so the wallet
 * keeps its current seed. Swaps the ecash so that this seed backs it up, then goes to the wallet.
 */
export const AddressNotRecovered = function () {
  const navigation = useNavigation()
  const headerBg = useThemeColor('header')

  // undefined = not yet known, first attempt swaps everything
  const remainingRef = useRef<string[] | undefined>(undefined)
  const [isSwapping, setIsSwapping] = useState(true)
  const [isAllSwapped, setIsAllSwapped] = useState(false)
  const [isModalVisible, setIsModalVisible] = useState(false)

  const swap = async function () {
    setIsModalVisible(false)
    setIsSwapping(true)

    try {
      const { remaining } = await WalletTask.swapAllQueueAwaitable(remainingRef.current)
      remainingRef.current = remaining
      setIsAllSwapped(remaining.length === 0)
    } catch (e: any) {
      log.error('[AddressNotRecovered] Swap failed', { error: e.message })
    }

    setIsSwapping(false)
    setIsModalVisible(true)
  }

  useEffect(() => {
    swap()
  }, [])

  const onClose = function () {
    setIsModalVisible(false)
    //@ts-ignore
    navigation.navigate('Tabs')
  }

  return (
    <>
      <BottomModal
        isVisible={isModalVisible}
        ContentComponent={
          <>
            <ResultModalInfo
              icon='faTriangleExclamation'
              iconColor={colors.palette.accent300}
              title={translate('recovery_completed')}
              message={translate(isAllSwapped ? 'recovery_addressNotRecoveredSwapped' : 'recovery_addressNotRecovered')}
            />
            <View style={$buttonContainer}>
              {!isAllSwapped && (
                <Button
                  tx='commonTryAgain'
                  onPress={swap}
                  style={{ marginRight: spacing.small }}
                />
              )}
              <Button
                preset='secondary'
                tx='commonClose'
                onPress={onClose}
              />
            </View>
          </>
        }
        onBackButtonPress={onClose}
        onBackdropPress={onClose}
      />
      {isSwapping && (
        <Loading
          statusMessage={translate('recovery_securingEcash')}
          textStyle={{ color: 'white' }}
          style={{ backgroundColor: headerBg, opacity: 1 }}
        />
      )}
    </>
  )
}

const $buttonContainer: ViewStyle = {
  flexDirection: 'row',
  alignSelf: 'center',
  marginTop: spacing.small,
}
