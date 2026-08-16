import { RedisStore } from 'cache-manager-ioredis-yet';

// keyv@5 (used internally by cache-manager@7 / @nestjs/cache-manager@3) requires a
// storage adapter exposing `get`, `set`, `delete`, and `clear` (see Keyv's own
// `_isValidStorageAdapter` check). `cache-manager-ioredis-yet` implements the older
// cache-manager `Store` interface instead (`get`, `set`, `del`, `reset`), so passing
// it straight into `CacheModule`'s `stores` array makes Keyv throw "Invalid storage
// adapter" at boot — found while fixing INVESTIGATION.md issue #7. `get`/`set` are
// already called with matching arguments either way, so this only needs to alias
// the two renamed methods; no new dependency is needed to bridge the two interfaces.
//
// `RedisStore`'s own .d.ts imports `Store`/`Config` from `cache-manager`, but
// cache-manager@7 (installed here) no longer exports either — so `RedisStore`'s
// declared type is missing get/set/del/reset even though they exist at runtime
// (confirmed by reading the compiled cache-manager-ioredis-yet source). This local
// interface describes the real runtime shape so the adapter can be typed correctly.
interface LegacyCacheStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, ttl?: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
  reset(): Promise<unknown>;
}

export class RedisKeyvAdapter {
  private readonly store: LegacyCacheStore;

  constructor(store: RedisStore) {
    this.store = store as unknown as LegacyCacheStore;
  }

  get = (key: string) => this.store.get(key);
  set = (key: string, value: unknown, ttl?: number) => this.store.set(key, value, ttl);
  delete = (key: string) => this.store.del(key);
  clear = () => this.store.reset();
}
