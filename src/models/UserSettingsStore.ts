import {Instance, SnapshotOut, types, flow} from 'mobx-state-tree'
import {KeyChain, log} from '../services'
import {LogLevel} from '../services/log/logTypes'
import { CurrencyCode, MintUnit } from '../services/wallet/currency'
import { ThemeCode } from '../theme'

export type UserSettings = {
  preferredUnit: MintUnit
  exchangeCurrency: CurrencyCode
  nextTheme: ThemeCode
  isOnboarded: boolean
  isAuthOn: boolean
  isPOSAuthOn: boolean
  isLocalBackupOn: boolean
  isBatchClaimOn: boolean
  isReceiveOnlyFromContactsOn: boolean // allow receiving over Nostr from unknown contacts
  isMintAuditOn: boolean // share a mint's url with the public auditor to show its availability
  isStandingOrderBackupOn: boolean // keep an encrypted copy of each standing order on the Minibits server
  isLoggerOn: boolean
  logLevel: LogLevel
}

export const UserSettingsStoreModel = types
    .model('UserSettingsStore')
    .props({        
        preferredUnit: types.optional(types.frozen<MintUnit>(), 'sat'),
        exchangeCurrency: types.optional(types.frozen<CurrencyCode | null>(), CurrencyCode.USD),
        nextTheme: types.optional(types.frozen<ThemeCode>(), ThemeCode.DEFAULT),
        isOnboarded: types.optional(types.boolean, false),
        isAuthOn: types.optional(types.boolean, false),
        isPOSAuthOn: types.optional(types.boolean, false),
        isBatchClaimOn: types.optional(types.boolean, true),
        isReceiveOnlyFromContactsOn: types.optional(types.boolean, false),
        // Opt-out, not opt-in: the mint detail screen is the only caller, so the
        // url leaves the device only when the user opens that one screen — and a
        // silently empty availability section would read as "not audited".
        // Optional with a default, so a pre-existing snapshot needs no migration.
        isMintAuditOn: types.optional(types.boolean, true),
        // On by default: encrypted to the seed's key and padded to a fixed size. Optional with a
        // default, so a pre-existing snapshot needs no migration.
        isStandingOrderBackupOn: types.optional(types.boolean, true),
        isLoggerOn: types.optional(types.boolean, true),
        logLevel: types.optional(types.frozen<LogLevel>(), LogLevel.ERROR)
    })
    .actions(self => ({
        setPreferredUnit: (preferredUnit: MintUnit) => {            
            self.preferredUnit = preferredUnit            
            return preferredUnit
        },
        setExchangeCurrency: (exchangeCurrency: CurrencyCode | null) => {  
            self.exchangeCurrency = exchangeCurrency            
            return exchangeCurrency
        },
        setNextTheme: (theme: ThemeCode) => {
            self.nextTheme = theme
            return theme
        },
        setIsOnboarded: (isOnboarded: boolean) => {            
            self.isOnboarded = isOnboarded
            return isOnboarded   
        },
        setIsAuthOn: flow(function* setIsAuthOn(
            isAuthOn: boolean,
        ) {
            log.trace(`[setIsAuthOn] from ${self.isAuthOn} to ${isAuthOn}`)
            if (self.isAuthOn !== isAuthOn) {
                yield KeyChain.updateAuthSettings(isAuthOn)
                self.isAuthOn = isAuthOn
                // Auto-disable POS auth when biometric auth is turned off
                if (!isAuthOn && self.isPOSAuthOn) {
                    self.isPOSAuthOn = false
                }
            }
            return isAuthOn
        }),
        setIsPOSAuthOn: (isPOSAuthOn: boolean) => {
            self.isPOSAuthOn = isPOSAuthOn
            return isPOSAuthOn
        },
        setIsBatchClaimOn: (isBatchClaimOn: boolean) => {            
            self.isBatchClaimOn = isBatchClaimOn            
            return isBatchClaimOn
        },
        setIsReceiveOnlyFromContactsOn: (isReceiveOnlyFromContactsOn: boolean) => {            
            self.isReceiveOnlyFromContactsOn = isReceiveOnlyFromContactsOn            
            return isReceiveOnlyFromContactsOn
        },
        setIsMintAuditOn: (isMintAuditOn: boolean) => {
            self.isMintAuditOn = isMintAuditOn
            return isMintAuditOn
        },
        setIsStandingOrderBackupOn: (isOn: boolean) => {
            self.isStandingOrderBackupOn = isOn
            return isOn
        },
        setIsLoggerOn: (isLoggerOn: boolean) => {
            self.isLoggerOn = isLoggerOn            
            return isLoggerOn
        },
        setLogLevel: (logLevel: LogLevel) => {            
            self.logLevel = logLevel            
            return logLevel
        },
    }))

export interface UserSettingsStore
  extends Instance<typeof UserSettingsStoreModel> {}
export interface UserSettingsStoreSnapshot
  extends SnapshotOut<typeof UserSettingsStoreModel> {}
