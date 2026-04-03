---
paths:
  - "services/**/*.ts"
  - "apps/*/app/api/**/*.ts"
---

# API Conventions

## Route Structure
- RESTful: GET /api/vehicles, POST /api/vehicles, GET /api/vehicles/:id
- Kebab-case for URL paths
- Plural nouns for collections
- Nest related resources: /api/vehicles/:id/photos

## Response Format
All API responses follow this shape:
```typescript
// Success
{ data: T, meta?: { page, limit, total } }

// Error
{ error: { code: string, message: string, details?: unknown } }
```

## Status Codes
- 200: Success
- 201: Created
- 400: Validation error (include Zod errors in details)
- 401: Not authenticated
- 403: Not authorized (wrong role)
- 404: Not found
- 500: Server error (log full error, return generic message)

## Validation
- Validate ALL inputs with Zod schemas
- Define schemas in the relevant /packages module
- Reuse schemas between frontend forms and API validation
