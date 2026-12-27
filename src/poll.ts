import { failure, noAnswer } from "./errors.ts"
import type { Input } from "./profile.ts"

export type Sample = (input: Input) => void
export type Reply = { sequence: number; input?: Input }
type Link = {
  device: object
  retry: number
  echo?: boolean
  write(bytes: Uint8Array<ArrayBuffer>): Promise<void>
  read(): Promise<Uint8Array | undefined>
  request(next: () => number): Uint8Array<ArrayBuffer>[]
  accept(chunk: Uint8Array): Reply[]
}

const sequences = new WeakMap<object, number>()
export const staleAfter = 500
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
export const sequenceOf = (bytes: Uint8Array) => bytes[6] | (bytes[7] << 8)

// A hidden tab or the page before a reload can need a moment to let go.
export async function whenFree(open: () => Promise<void>, signal: AbortSignal) {
  for (let tries = 0; ; tries++) {
    try {
      return await open()
    } catch (error) {
      if (tries === 3 || (error as Error)?.name !== "NetworkError") throw error
      await delay(250)
      if (signal.aborted) throw error
    }
  }
}

export async function pollRemote(link: Link, signal: AbortSignal, sample: Sample, stale: () => void, limit: number) {
  const late = new Set<number>()
  let pending: number | undefined
  let retry = link.retry
  let deadline = 0
  let answered = false
  let stopped = false
  let wake = () => {}
  let stop!: () => void
  const cancelled = new Promise<void>((resolve) => {
    stop = () => {
      stopped = true
      wake()
      resolve()
    }
  })
  const next = () => {
    const sequence = sequences.get(link.device) ?? 0x34eb
    sequences.set(link.device, (sequence + 1) & 65535)
    return sequence
  }
  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  let silence: number | undefined
  let timeout: number | undefined
  const watch = () => {
    const armed = performance.now()
    clearTimeout(timeout)
    timeout = setTimeout(() => {
      // A page that froze has unread replies waiting, so a very late timer is not silence.
      if (performance.now() - armed > limit + 500) watch()
      else stop()
    }, limit)
  }
  watch()
  signal.addEventListener("abort", stop, { once: true })
  const send = async () => {
    while (!stopped) {
      const now = performance.now()
      if (pending !== undefined) {
        if (now < deadline) {
          await wait(deadline - now)
          continue
        }
        // Back off, or a remote slower than the retry would build a growing queue.
        late.add(pending)
        if (answered) retry = Math.min(250, retry * 2)
      }
      const frames = link.request(next)
      pending = sequenceOf(frames[frames.length - 1])
      late.delete(pending)
      deadline = now + retry
      for (const bytes of frames) await link.write(bytes)
    }
  }
  const receive = async () => {
    while (!stopped) {
      const chunk = await link.read()
      if (stopped) return
      if (!chunk?.length) {
        await delay(10)
        continue
      }
      for (const { sequence, input } of link.accept(chunk)) {
        if (link.echo && (sequence !== pending || performance.now() >= deadline)) continue
        if (!late.delete(sequence)) pending = undefined
        if (!input || stopped) continue
        answered = true
        clearTimeout(silence)
        silence = setTimeout(stale, staleAfter)
        watch()
        sample(input)
      }
      if (pending === undefined) wake()
    }
  }
  try {
    if (signal.aborted) return
    await Promise.race([send(), receive(), cancelled])
    if (!signal.aborted) throw noAnswer()
  } catch (error) {
    if (!signal.aborted) throw failure(error, "transfer")
  } finally {
    stop()
    signal.removeEventListener("abort", stop)
    clearTimeout(silence)
    clearTimeout(timeout)
  }
}
