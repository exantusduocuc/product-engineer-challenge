# Investigation Report — Reported Production Issues

This document records the investigation behind the fixes on this branch: the root cause of each
reported symptom, how it was reproduced with real data, its user/business impact, and the solution
applied (or proposed, for issues not yet fixed). See [INSTRUCTIONS.md](./INSTRUCTIONS.md) for the
original problem statement.

## Reported symptoms

- Some requests are extremely slow or never complete
- Intermittent errors occur in certain flows
- Data is sometimes inconsistent or missing
- Cache behavior does not match expectations
- Some failures produce vague or misleading error messages

## Methodology

Each issue below was first located by reading the codebase, then reproduced against a running
instance with real requests (via curl / Insomnia) to confirm the failure with concrete evidence
before any fix was written. Issues are ranked by user/business impact, not technical complexity.

---

## 🔴 Critical — blocks a core flow or corrupts data

### Issue #1 — Unbounded payment retries (checkout can hang for minutes)

**Symptom explained:** "Requests extremely slow or never complete"

**Root cause:** `OrdersService.processPayment` retried up to 1000 times with a fixed 100ms delay
between attempts, against a payment call that fails randomly 10% of the time, with no backoff and
no time budget.

**Reproduction:** 20 orders were created and paid sequentially, timing each payment call.

| Latency | Payments | % |
|---|---|---|
| ~0.11–0.12s (no retry) | 16 / 20 | 80% |
| ~0.32–0.33s (1 retry) | 4 / 20 | 20% |

1 in 5 payments already needed a retry in normal use — not an edge case. Each retry costs ~3x the
baseline response time (100ms simulated payment latency + 100ms fixed backoff + 100ms retry
attempt), and with no cap, an unlucky streak of consecutive failures has no upper bound on latency.

**Impact:** checkout is the core purchase flow. A hang here reads to the user as "I can't buy this."

**Fix applied:** capped retries to 3 attempts, with exponential backoff + jitter instead of a fixed
delay, so failures are still retried (preserving the original intent) but with a bounded worst case.

*Trade-off note:* a circuit breaker (tracking failures across requests and short-circuiting calls to
the payment service for a cooldown window) would be a more robust long-term resilience pattern, but
it introduces new shared state/architecture that isn't part of fixing this bug's root cause — out of
scope for this fix.

---

### Issue #2 — `GET /orders/:id/full` always fails

**Symptom explained:** "Vague or misleading error messages"

**Root cause:** the endpoint built a circular reference (`order.user.latestOrder = order`) and then
called `JSON.stringify` on it, which always throws.

**Reproduction:** calling the endpoint on any existing order returned:
```json
{ "statusCode": 500, "message": "Internal server error" }
```
with the real cause only visible in server logs:
```
TypeError: Converting circular structure to JSON
    --> starting at object with constructor 'Object'
    |     property 'user' -> object with constructor 'Object'
    --- property 'latestOrder' closes the circle
```

**Impact:** not intermittent — the endpoint was 100% unusable, and the client never learns why.

**Fix applied:** removed the circular self-reference and the redundant
`JSON.parse(JSON.stringify(...))` round-trip. The order's already-loaded relations (`user`, `items`,
`items.product`, `items.product.category`) are exactly the "full details" the endpoint promises.

---

### Issue #3 — Stock overselling / lost updates under concurrency

**Symptom explained:** "Data is sometimes inconsistent or missing"

**Root cause:** stock was read, decremented in application code, and written back — with no
transaction and no `await` on the write. Concurrent requests could all read the same stock value
before any of them wrote back.

**Reproduction:** a product was created with `stock = 30`. 10 concurrent order requests were fired
(3 units each, 30 units requested in total).

| | Value |
|---|---|
| Orders created | 10 / 10 (all "succeeded") |
| Stock before | 30 |
| Stock after | 27 |

All 10 orders were confirmed — 30 units promised to customers — but stock only dropped by 3, as if
a single order had gone through. Every concurrent request read `stock: 30`, independently computed
`30 - 3 = 27`, and the final write ignored the other 9 requests entirely.

**Impact:** the system can confirm orders it cannot fulfill, leading to cancellations, refunds, and
loss of trust — a direct data-integrity and fulfillment risk.

**Fix applied:** order creation now runs inside a single DB transaction, and the stock deduction is
an atomic, conditional `UPDATE ... WHERE stock >= quantity` executed at the database level (not
read-modify-write in application code), closing the race. Stock restoration on cancellation was
fixed the same way (atomic increment), for consistency.

---

## 🟠 High — breaks a user-facing feature silently, or for a common data shape

### Issue #4 — Product search cache shared across all queries

**Symptom explained:** "Cache behavior does not match expectations"

**Root cause:** `searchProducts` cached results under a single fixed key (`'product-search'`)
regardless of the query string.

**Reproduction:** with real products in the catalog:

| Request | Should return | Actually returned |
|---|---|---|
| `GET /products/search?q=mouse` | Wireless Mouse | `[]` |
| `GET /products/search?q=backpack` | Backpack, Backpack Test | `[]` |

Both distinct queries, both with real matches in the catalog, returned the exact same (wrong,
empty) cached result — confirming any prior search poisons every subsequent search for 60 seconds.

**Impact:** product search is a core discovery feature; the bug is silent (no error, wrong data),
so every user after the first searcher in a 60s window sees incorrect results without knowing it.

**Fix applied:** the cache key now includes the normalized query (`` `product-search:${query.toLowerCase()}` ``).

**Re-verification:** re-tested by checking out `main` (the original code, pre-fix) and firing the
same two queries back-to-back:
```
$ curl -s "http://localhost:3000/products/search?q=mouse" && echo && curl -s ".../search?q=backpack"
[{"id":1,"name":"Wireless Mouse", ...}]
[{"id":1,"name":"Wireless Mouse", ...}]   <- backpack query returned the mouse result — bug confirmed on main
```
Then the same two requests were re-run on the fix branch, immediately after each other (no
60-second gap): `mouse` correctly returned only Wireless Mouse, and `backpack` correctly returned
Backpack + Backpack Test — confirming the fix.

---

### Issue #5 — Category tree crashes for hierarchies deeper than 1 level

**Symptom explained:** "Vague or misleading error messages" / "Intermittent errors"

**Root cause:** `buildCategoryTree` recurses into `category.parent.parent`, but the query only
eager-loads the immediate `parent` relation, not the grandparent.

**Reproduction:** a 3-level hierarchy was created (Root → Middle → Leaf). Requesting the tree for
Leaf returned:
```json
{ "statusCode": 500, "message": "Internal server error" }
```
with the real cause in server logs:
```
TypeError: Cannot read properties of undefined (reading 'id')
    at ProductsService.buildCategoryTree (products.service.ts:96:20)
    at ProductsService.buildCategoryTree (products.service.ts:102:26)
```

**Impact:** any category with 2+ levels of ancestors breaks this endpoint — a normal catalog shape,
not an edge case.

**Fix applied:** the ancestor chain is now walked with explicit queries (following `parentId`
upward until `null`) instead of assuming the relation tree was fully eager-loaded. The same fix was
applied symmetrically to descendants (`children`), which had the identical bug in the other
direction — see the note in Issue #5's fix in the code for details.

---

### Issue #7 — Redis cache is never actually used

**Symptom explained:** "Cache behavior does not match expectations"

**Root cause:** initially suspected to be a `REDIS_DB` env var being ignored — reproduction revealed
something more fundamental. The `CacheModule` configuration passes the Redis store under the key
`store` (singular), but the installed `@nestjs/cache-manager@3.1.0` expects `stores` (plural,
array) — an API change between versions. Because the key doesn't match, the module silently falls
back to `cache-manager`'s in-memory default store.

**Reproduction:**
1. Manual write/read directly against Redis confirmed Redis itself is healthy.
2. Triggering an app code path that calls `cacheManager.set(...)` (`GET /users/1`), immediately
   followed by `redis-cli info keyspace`, showed **no key ever written by the app**, in any Redis
   database — confirmed after a full app restart, ruling out a stale connection.

**Impact:** worse than a config typo — the entire point of using Redis (a cache shared across app
instances) doesn't work. With more than one instance running (typical in production), each instance
would have its own disconnected in-memory cache, causing users to see inconsistent data depending
on which instance served their request. This is the root explanation for "cache behavior does not
match expectations."

**Fix applied:** the Redis store is now passed as `stores: [redisStore]` (matching the installed
package's expected shape), and `process.env.REDIS_DB` is used instead of a hardcoded `0`. Wiring
this up correctly surfaced a second, deeper bug — see Issue #9.

---

## 🟡 Medium — affects an internal/ops-facing flow, not the end user directly

### Issue #6 — Batch product processing hides failures and reports false success

**Symptom explained:** "Intermittent errors" + misleading success responses

**Root cause:** each item's error is swallowed with a generic `console.log`, and the response always
reports `success: true` regardless of how many items actually failed.

**Reproduction:** `POST /products/batch` with `{"productIds": [1, 2, 9999]}` (9999 doesn't exist):
```json
{ "success": true, "processed": 2 }
```
Server log: `Error processing product` — no id, no reason.

**Impact:** whoever operates the catalog (admin/ops) has no signal that an update failed, beyond
manually comparing `processed` to the array length — and even then, no idea which id or why.

**Fix applied:** individual failures are now collected with their id/reason and returned in the
response (`{ success, processed, failed: [{ id, error }] }`), with `success` reflecting whether
anything actually failed.

---

## 🟢 Low — general hygiene, compounds the other issues' symptoms

### Issue #8 — No global exception filter

**Symptom explained:** compounds "vague or misleading error messages"

**Root cause:** there's no global `ExceptionFilter`, so any unanticipated error (like issues #2 and
#5 before their fixes) surfaces to the client as a bare `{"statusCode":500,"message":"Internal
server error"}`, with zero detail — while errors the code *did* anticipate (e.g.
`NotFoundException`) return clear, specific messages. That inconsistency is itself confusing: the
API is only as clear as whatever the developer happened to think of.

**Impact:** doesn't cause a bug on its own, but it's the reason every unhandled error in this system
reads as opaque and unhelpful to users and support alike.

**Fix applied:** a global `ExceptionFilter` now normalizes error responses consistently across the
API. Anticipated exceptions pass through unchanged; unanticipated ones get a generic client-facing
message plus a correlation `errorId`, while the full detail (stack trace, request params/body,
redacted for sensitive fields) goes only to the server log.

---

## 🔴 Critical — found while implementing the fix for Issue #7

### Issue #9 — Redis store isn't Keyv-compatible; app fails to boot once actually wired up

**Symptom explained:** not one of the originally reported symptoms — this bug was latent and never
manifested in practice, because Issue #7 meant the Redis store was never actually passed to Keyv in
the first place. Fixing #7 (routing the store through the `stores` key Keyv actually reads) is what
exposed it.

**Root cause:** `keyv@5` (used internally by `cache-manager@7` / `@nestjs/cache-manager@3`) requires
a storage adapter exposing `get`, `set`, `delete`, and `clear` — enforced by Keyv's own
`_isValidStorageAdapter` check. `cache-manager-ioredis-yet` implements the older `cache-manager`
`Store` interface instead (`get`, `set`, `del`, `reset`): same `get`/`set` signatures, but the
delete/clear methods are named differently. Passed directly into `stores`, Keyv's constructor throws
immediately.

A second, related problem surfaced at the type level: `cache-manager-ioredis-yet`'s own type
declarations import `Store`/`Config` from `cache-manager`, but the installed `cache-manager@7` no
longer exports either — so its `RedisStore` type is missing `get`/`set`/`del`/`reset` even though
they exist at runtime (confirmed by reading the compiled package source directly).

**Reproduction:** after fixing Issue #7 (`store` → `stores`) and restarting the app, it failed to
boot entirely:
```
ERROR [ExceptionHandler] Error: Invalid storage adapter
    at new Keyv (.../keyv/dist/index.cjs:299:15)
    at cachingFactory (.../@nestjs/cache-manager/dist/cache.providers.js:35:24)
```

**Impact:** without this fix, correctly wiring up Redis caching (the fix for #7) would have taken
the entire application down at startup — a regression worse than the bug it was meant to fix.

**Fix applied:** added a small adapter (`RedisKeyvAdapter`) that wraps the `cache-manager-ioredis-yet`
store and aliases `del` → `delete` and `reset` → `clear`, satisfying Keyv's interface without adding
any new dependency. A local TypeScript interface describes the store's real runtime shape (verified
by reading its compiled source), since the package's own published types are broken against the
installed `cache-manager` version.

---

## Considered and ruled out

**Category cycles (`Category.parentId`):** initially flagged as a risk — a cyclic parent chain
(A → B → A) would send the new `buildAncestorChain`/`buildDescendantTree` recursion (Issue #5's fix)
into infinite recursion. On closer inspection this isn't reachable through the API: there is no
`PATCH`/`PUT` endpoint for categories, only `POST` (create) and read endpoints, and `parentId` can
only ever reference a category that already exists at creation time. Since ids are never reassigned,
the parent graph is structurally guaranteed to be a forest (no cycles possible) as long as data only
enters through this API. No fix applied — there's nothing to fix.

---

## Additional validation gaps found on re-audit

A second, more careful pass over every DTO, entity, service, and controller (prompted by finding the
duplicate-email crash while testing Issue #8's filter) turned up several more instances of the same
underlying pattern: input that passes DTO validation but crashes with a raw, untranslated database
error instead of a clean 4xx response. Each is its own root cause, but they all produce the same
symptom family ("vague or misleading error messages" / "data inconsistent or missing").

### Issue #10 — Foreign-key and quantity fields accepted decimals

**Symptom explained:** "Vague or misleading error messages"

**Root cause:** `categoryId`, `parentId`, `userId`, `productId`, and `quantity` were all validated
with `@IsNumber()`, which accepts decimals (e.g. `1.5`). All of them map to integer columns (primary
keys, foreign keys, or a unit count), so a decimal value passes validation and then crashes with a
raw Postgres type error when TypeORM tries to write it.

**Fix applied:** changed all five fields to `@IsInt()` in `CreateProductDto`, `CreateCategoryDto`,
`OrderItemDto`, and `CreateOrderDto`.

---

### Issue #11 — No existence check for `categoryId` / `parentId` before insert

**Symptom explained:** "Vague or misleading error messages"

**Root cause:** `ProductsService.create()` and `.createCategory()` passed `categoryId`/`parentId`
straight to `save()` without checking whether the referenced row exists. An id that doesn't exist
passes DTO validation (it's just a valid integer) and then crashes with a raw foreign-key-violation
error from Postgres, instead of a clear 404.

**Fix applied:** both methods now call `findCategory(id)` first when the field is provided, which
throws a proper `NotFoundException` (`Category #9999 not found`) before ever reaching the database.

---

### Issue #12 — `PATCH /orders/:id/status` didn't validate the status value

**Symptom explained:** "Vague or misleading error messages"

**Root cause:** the controller read the body as `@Body('status') status: OrderStatus` — a
TypeScript type annotation only, not a runtime check. Any string (`{"status": "banana"}`) passed
straight through to `ordersRepository.save()`, which crashed with a raw Postgres
"invalid input value for enum" error instead of a clean validation error.

**Fix applied:** added `UpdateOrderStatusDto` with `@IsEnum(OrderStatus)` and switched the controller
to use it via `@Body()`, so an invalid status is now rejected with a clear 400 before it ever reaches
the database.

---

### Issue #13 — Product search cache never invalidates when the catalog changes

**Symptom explained:** "Cache behavior does not match expectations"

**Root cause:** fixing Issue #4 made each search query cache under its own key, but nothing ever
invalidated those cached entries when a product was created, updated, or removed. A search that
returned `[]` before a matching product existed would keep returning that stale `[]` for up to 60
seconds after the product was created.

**Fix applied:** `ProductsService.create()` and `.remove()` now call `cacheManager.clear()` after
writing. There's no per-query key tracking in place, so this clears the entire cache (including the
unrelated user cache) rather than only the affected search keys — a deliberately simple fix given
how little this app actually caches; the only cost is a harmless extra cache miss elsewhere.

---

### Issue #14 — `CreateOrderDto.items` had no minimum length

**Symptom explained:** "Data is sometimes inconsistent or missing"

**Root cause:** `items` was validated with `@IsArray()` only, so `items: []` passed validation and
created a real order with no line items and `total: 0`.

**Fix applied:** added `@ArrayMinSize(1)`, rejecting empty item arrays with a clear 400.

---

### Issue #15 — No duplicate-email check before insert

**Symptom explained:** "Vague or misleading error messages"

**Root cause:** `email` is unique at the DB level (`@Column({ unique: true })`), but `UsersService.create()`
never checked for an existing email before calling `save()`. This was actually how Issue #8's global
exception filter first got tested: creating a second user with the same email produced a
raw, unhandled crash instead of a clean validation error.

**Reproduction:** `POST /users` twice with the same email. First call succeeds; second call crashed
with:
```
ERROR [ExceptionsHandler] [<id>] POST /users params={} body={"email":"duplicado@test.com","name":"Test User"} - QueryFailedError: duplicate key value violates unique constraint "UQ_97672ac88f789774dd47f7c8be3"
```
returning a generic `{"statusCode":500,"message":"Internal server error","errorId":"..."}` to the
client — a normal, expected business case (someone signing up twice) treated as an unanticipated
server crash.

**Impact:** duplicate signups are a routine occurrence, not an edge case — this was the single most
likely error a real user would hit, and it gave them nothing actionable.

**Fix applied:** `create()` now checks for an existing user with the same email first and throws a
`ConflictException` (`Email ... is already in use`, HTTP 409) before ever reaching the database. As
an anticipated exception, it no longer triggers the exception filter's error-level log — the
duplicate-email log noise is gone because the case is now handled, not because logging was reduced.

---

## Minor cleanup (not bugs, no user-facing effect)

- **Unused `cacheManager` injection in `OrdersService`:** never called anywhere in the file (orders
  were never cached) — removed, along with the now-unused `ProductsService` injection (order
  creation/cancellation talk to `Product` directly through the transaction manager since Issue #3's
  fix) and the `ProductsModule` import in `OrdersModule` that existed only to support it.
- **Unused `IsBoolean` import in `create-product.dto.ts`:** imported but never used — removed.
