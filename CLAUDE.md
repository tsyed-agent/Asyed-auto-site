# Asyed Auto — Dealership Management Suite

## Project Overview
Full-stack software suite for a used car dealership. Turborepo monorepo.
Every feature must be designed for integration from day one.

## Architecture Rules (NEVER violate)
- Business logic lives in /packages — NEVER in /apps
- /apps only contain UI, routing, and page layout — they import from /packages
- All cross-package communication goes through typed interfaces
- Database access ONLY through /packages/database (Prisma client)
- Auth ONLY through /packages/auth
- Never hardcode API keys — use environment variables via .env files
- Every package exports a clean public API from its index.ts

## Tech Stack
- Runtime: Node.js 22+ with TypeScript (strict mode)
- Monorepo: Turborepo + pnpm workspaces
- Frontend: Next.js 14+ (App Router) for website/admin/crm
- Mobile: React Native (Expo)
- Backend API: Next.js API routes + Fastify for standalone services
- Database: PostgreSQL + Prisma ORM
- Auth: NextAuth.js (roles: dealer, admin, customer)
- File Storage: Supabase Storage or S3-compatible
- Background Jobs: BullMQ + Redis
- AI/Chatbot: Claude API (Anthropic SDK)
- Styling: Tailwind CSS + shadcn/ui components

## Monorepo Commands
- `pnpm dev` — start all apps in dev mode
- `pnpm build` — build all packages and apps
- `pnpm test` — run all tests across workspace
- `pnpm lint` — lint everything
- `pnpm typecheck` — TypeScript check across workspace
- `pnpm db:migrate` — run Prisma migrations
- `pnpm db:generate` — regenerate Prisma client
- `pnpm db:studio` — open Prisma Studio
- `pnpm db:seed` — seed development data

## Package Responsibilities
- **packages/database**: Prisma schema, migrations, seeds, shared DB client
- **packages/auth**: Authentication, authorization, roles, sessions, JWT
- **packages/inventory**: Vehicle CRUD, status machine, photo management, search
- **packages/pricing**: VIN decoder API, market valuation, price history tracking
- **packages/crm-core**: Contacts, leads, deal pipeline, tasks, notes, activity log
- **packages/integrations**: Facebook Marketplace, auction sites, external API connectors
- **packages/chatbot**: AI chat engine (Claude API), conversation state, handoff to human
- **packages/storage**: File upload, document management, bill of sale PDFs
- **packages/automations**: Workflow engine, triggers, scheduled jobs, notifications
- **packages/ui**: Shared React component library (buttons, forms, tables, cards, modals)

## App Responsibilities
- **apps/website**: Customer-facing — inventory search, vehicle details, chat, contact forms
- **apps/admin**: Dealer panel — inventory management, CRM, integrations, settings
- **apps/crm**: Dedicated CRM interface — leads, pipeline, deals, documents
- **apps/mobile**: React Native app — inventory browse, CRM on the go, notifications

## Integration Map
```
website  ← inventory, pricing, chatbot, auth
admin    ← inventory, crm-core, integrations, pricing, auth, storage, automations
crm      ← crm-core, inventory, auth, storage, automations
mobile   ← inventory, crm-core, auth (read-heavy)
services/api ← all packages (API gateway)
```

## Code Standards
- TypeScript strict mode everywhere — no `any` without a comment explaining why
- All /packages functions must have JSDoc on public exports
- Tests required for all business logic in /packages
- Use Zod for runtime validation at API boundaries
- Prisma for ALL database access — no raw SQL without approval
- Error handling: use typed Result<T, E> pattern, not try/catch for business logic
- Naming: camelCase for variables/functions, PascalCase for types/components, kebab-case for files

## Development Phases
Phase 1: Foundation — monorepo scaffold, database schema, auth, shared UI
Phase 2: Core — inventory management, admin panel, customer website
Phase 3: CRM — contacts, leads, deals, pipeline, documents
Phase 4: Integrations — Facebook Marketplace, VIN decoder, pricing
Phase 5: Advanced — chatbot, automations, mobile app, auction sites

## Current Phase
Phase 1: Foundation — setting up scaffold and configuration
