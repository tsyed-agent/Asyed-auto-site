---
paths:
  - "packages/**"
---

# Package Development Rules

## Every Package Must Have
- `src/index.ts` — clean public API, only export what consumers need
- `package.json` with name `@asyed-auto/package-name`
- `tsconfig.json` extending root tsconfig
- `src/__tests__/` directory with tests
- JSDoc on every exported function/type

## Public API Pattern
```typescript
// src/index.ts — ONLY re-export the public interface
export type { Vehicle, VehicleStatus, CreateVehicleInput } from './types'
export { createVehicle, updateVehicle, archiveVehicle } from './vehicles'
export { searchInventory } from './search'
// Internal helpers stay INTERNAL — do not export them
```

## Testing
- Unit test all business logic functions
- Mock the Prisma client in tests (don't hit real DB in unit tests)
- Integration tests in `src/__tests__/integration/` — these CAN use DB
- Test happy path AND error cases AND edge cases (empty, null, max size)

## TypeScript Rules
- Strict mode enforced — no escape hatches
- `any` requires a comment: `// eslint-disable-next-line @typescript-eslint/no-explicit-any — reason`
- Prefer `unknown` over `any` for external data
- Use discriminated unions for state: `{ status: 'loading' } | { status: 'success', data: T }`
