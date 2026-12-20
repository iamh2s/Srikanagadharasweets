import type { Store } from 'express-rate-limit'
import { RedisStore } from 'rate-limit-redis'
import { DependencyUnavailable } from './dependencyUnavailable.js'
import type { createFoundation } from './foundation.js'

export function redisRateLimitStore(
  redis: ReturnType<typeof createFoundation>['redis'],
  prefix: string,
): Store {
  let options: Parameters<NonNullable<Store['init']>>[0]
  let initializing: Promise<RedisStore> | undefined

  function getStore() {
    if (!redis.isReady) throw new DependencyUnavailable('Rate-limit Redis is offline.')
    initializing ??= (async () => {
      const store = new RedisStore({
        prefix,
        sendCommand: (...args: string[]) => redis
          .withCommandOptions({ abortSignal: AbortSignal.timeout(1500) }).sendCommand(args),
      })
      await store.init(options)
      return store
    })().catch(error => {
      initializing = undefined
      throw error
    })
    return initializing
  }

  async function execute<T>(command: (store: RedisStore) => Promise<T>): Promise<T> {
    try {
      return await command(await getStore())
    } catch {
      initializing = undefined
      throw new DependencyUnavailable('Rate-limit storage unavailable.')
    }
  }

  return {
    prefix,
    init(config) { options = config },
    increment(key) { return execute(store => store.increment(key)) },
    // The limiter takes a count back after the response, where nothing catches a rejection: a throw here would end the
    // process. A missed take-back only leaves one count too many, which errs closed. The line names the limiter, never the key.
    decrement(key) {
      return execute(store => store.decrement(key)).catch(() => {
        console.warn(JSON.stringify({ event: 'rate_limit_decrement_failed', prefix }))
      })
    },
    resetKey(key) { return execute(store => store.resetKey(key)) },
  }
}
