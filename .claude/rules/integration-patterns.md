---
paths:
  - "packages/integrations/**"
---

# Integration Conventions

## Every External Integration Must Have
1. A typed client class in `src/clients/`
2. Zod schemas for all API responses
3. A retry utility with exponential backoff
4. A queue-based publisher for write operations (BullMQ)
5. Environment variable validation on startup (fail fast)
6. Comprehensive logging (request, response, errors)

## Error Handling Pattern
```typescript
type IntegrationResult<T> =
  | { success: true; data: T }
  | { success: false; error: IntegrationError }

type IntegrationError = {
  code: 'RATE_LIMITED' | 'AUTH_FAILED' | 'NOT_FOUND' | 'UPSTREAM_ERROR' | 'TIMEOUT'
  message: string
  retryable: boolean
  retryAfterMs?: number
}
```

## Rate Limiting
- Implement token bucket or sliding window rate limiter per integration
- Queue excess requests rather than dropping them
- Log rate limit hits with context

## Credential Management
- All credentials via environment variables (never hardcoded)
- Validate env vars at module init with Zod
- Use different credentials per environment (dev/staging/prod)

## Current Integrations to Build
1. Facebook Marketplace — vehicle listings CRUD
2. VIN decoder — NHTSA free API + paid fallback
3. Vehicle pricing — NADA, KBB, or similar
4. Auction sites — Manheim/ADESA (Phase 5)
