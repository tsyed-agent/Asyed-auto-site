---
paths:
  - "packages/database/**"
  - "packages/*/src/db/**"
---

# Database Conventions

## Schema Rules
- All models: id (String @id @default(cuid())), createdAt, updatedAt
- Soft delete: deletedAt DateTime? — never hard delete user-facing records
- Enums in ALL_CAPS for values
- Relation names must be explicit and descriptive
- Index fields used in WHERE/ORDER BY queries

## Naming
- Models: PascalCase singular (Vehicle, Contact, Deal)
- Fields: camelCase (firstName, vinNumber, listPrice)
- Enums: PascalCase name, SCREAMING_SNAKE values

## Migration Rules
- Never rename a column directly — add new, migrate data, deprecate old
- Never drop columns in the same migration that removes references to them
- Migrations are permanent — write them carefully
- Always include a rollback strategy comment

## Seed Data
- Seeds provide realistic development data
- Seed at least 20 vehicles with varied statuses
- Seed at least 10 contacts in various lead stages
- Seed a dealer admin user and a test customer user
