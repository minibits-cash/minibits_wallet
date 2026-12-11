import {redactSensitive} from '../src/services/logService'

test('seedHash is masked in urls and strings, other hashes are kept', () => {
  const hash = 'a1'.repeat(32)
  expect(redactSensitive(`https://x/v3/profile/seedHash/${hash}`)).toBe('https://x/v3/profile/seedHash/[redacted]')
  expect(redactSensitive(`{"seedHash": "${hash}"}`)).toBe('{"seedHash": "[redacted]"}')
  expect(redactSensitive(`https://x/v3/donation/${hash}`)).toContain(hash)
})
