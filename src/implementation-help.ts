import type { LocalStore } from './store.js'

export const helpLink = 'https://www.getwickedgrowth.com/work-with-me/'

// Only after a repeat interactive success. No install ID, report details,
// timestamps or usage requests. A broken or read-only store stays quiet.
export async function offerImplementationHelp(store: LocalStore) {
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    !process.stderr.isTTY ||
    process.env.CI ||
    process.env.TERM === 'dumb' ||
    /^(0|off|false|no)$/i.test(process.env.GWG_SEO_TIPS?.trim() ?? '')
  )
    return
  try {
    const state = await store.read<unknown>('implementation-tip')
    if (state === undefined) {
      await store.write('implementation-tip', 'ready')
    } else if (state === 'ready') {
      await store.write('implementation-tip', 'shown')
      process.stderr.write(
        'Building an AI-native system around this workflow? Talk to Get Wicked Growth.\n' +
          helpLink +
          '\n',
      )
    }
  } catch {
    // A tip can never change the result of a completed command.
  }
}
