/**
 * Closing the push-started NWC listener on Android: its relay subscription must close with the
 * foreground service, but stopping another task's service must not end the app's own listening.
 */
jest.mock('../src/services/logService', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))
jest.mock('react-native', () => ({Platform: {OS: 'android'}}))
jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  default: {
    getDisplayedNotifications: jest.fn(async () => []),
    isChannelCreated: jest.fn(async () => true),
    displayNotification: jest.fn(async () => 'n1'),
    stopForegroundService: jest.fn(async () => {}),
  },
  AndroidForegroundServiceType: {}, AndroidImportance: {}, AuthorizationStatus: {},
}))
jest.mock('@react-native-firebase/messaging', () => ({}))
jest.mock('../src/utils/eventEmitter', () => ({emit: jest.fn()}))
jest.mock('../src/theme', () => ({colors: {palette: {}}}))
jest.mock('../src/components/MinibitsIcon', () => ({}))
jest.mock('../src/services/nostrService', () => ({NostrClient: {}}))
jest.mock('../src/services/walletService', () => ({}))
jest.mock('../src/services/wallet/currency', () => ({}))
jest.mock('../src/models/NwcStore', () => ({LISTEN_FOR_NWC_EVENTS: 'listen', nwcPngUrl: ''}))
jest.mock('../src/services/syncQueueService', () => ({
  SyncQueue: {getSyncQueue: () => ({getAllTasksDetails: () => []})},
}))
const mockReset = jest.fn()
jest.mock('../src/models', () => ({rootStoreInstance: {nwcStore: {resetSubscription: () => mockReset()}}}))

import notifee from '@notifee/react-native'
import {NotificationService} from '../src/services/notificationService'

beforeEach(() => jest.clearAllMocks())
afterEach(() => jest.useRealTimers())

test('an idle listener closes its subscription and the foreground service', async () => {
  jest.useFakeTimers()
  await NotificationService.createNwcListenerNotification()
  await jest.advanceTimersByTimeAsync(14_000)
  expect(mockReset).toHaveBeenCalledTimes(1)
  expect(notifee.stopForegroundService).toHaveBeenCalledTimes(1)
})

test("stopping another task's service leaves the subscription open", async () => {
  await NotificationService.closeNwcListener()
  expect(notifee.stopForegroundService).toHaveBeenCalledTimes(1)
  expect(mockReset).not.toHaveBeenCalled()
})
