# Asyed Auto — Architecture Overview

## Monorepo Structure

```
asyed-auto/
├── apps/
│   ├── website/       Next.js — customer-facing site (inventory, chat, contact)
│   ├── admin/         Next.js — dealer back-office (inventory, CRM, settings)
│   ├── crm/           Next.js — dedicated CRM interface (leads, pipeline, docs)
│   └── mobile/        React Native (Expo) — mobile CRM + inventory browse
│
├── packages/          Shared business logic (consumed by apps)
│   ├── database/      Prisma schema, migrations, seeds, shared DB client
│   ├── auth/          NextAuth config, roles, session helpers
│   ├── inventory/     Vehicle CRUD, status machine, photo management
│   ├── pricing/       VIN decoder, market valuation, price history
│   ├── crm-core/      Contacts, leads, deals, tasks, notes, activity log
│   ├── integrations/  Facebook, auction sites, external APIs
│   ├── chatbot/       Claude AI chat, conversation state, handoff
│   ├── storage/       File upload, documents, bill of sale PDFs
│   ├── automations/   Workflows, triggers, scheduled jobs, notifications
│   └── ui/            Shared React component library
│
├── services/
│   ├── api/           Standalone Fastify API gateway
│   └── workers/       BullMQ background job processors
│
└── docs/              Architecture, API specs, integration guides
```

## Data Flow

```
[Customer] → website → packages/inventory + chatbot + auth
[Dealer]   → admin   → packages/inventory + crm-core + integrations
[Staff]    → crm     → packages/crm-core + inventory + storage
[Mobile]   → mobile  → packages/inventory + crm-core (read-heavy)
```

## Key Architectural Decisions

1. **Monorepo**: All code in one repo for atomic changes and shared contracts
2. **Shared packages**: Business logic never duplicated across apps
3. **Prisma single schema**: One source of truth for the entire data model
4. **Typed interfaces**: All package APIs are TypeScript-first
5. **Environment-based config**: Zero hardcoded credentials anywhere
6. **Queue-based integrations**: Facebook/auction posting is async via BullMQ

## Development Phases

| Phase | Scope | Status |
|-------|-------|--------|
| 1 | Foundation: scaffold, schema, auth, shared UI | 🚧 In Progress |
| 2 | Core: inventory, admin panel, customer website | ⏳ Pending |
| 3 | CRM: contacts, leads, deals, documents | ⏳ Pending |
| 4 | Integrations: Facebook, VIN decoder, pricing | ⏳ Pending |
| 5 | Advanced: chatbot, automations, mobile, auctions | ⏳ Pending |
