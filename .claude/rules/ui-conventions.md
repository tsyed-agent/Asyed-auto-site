---
paths:
  - "apps/website/**"
  - "apps/admin/**"
  - "apps/crm/**"
  - "packages/ui/**"
---

# UI/Frontend Conventions

## Component Structure
```
ComponentName/
├── index.tsx          ← main component
├── ComponentName.tsx  ← if complex, split logic here
└── types.ts           ← component-specific types if needed
```

## Tailwind Usage
- Mobile-first: base styles for mobile, then sm:, md:, lg: for larger screens
- Use CSS variables for brand colours (defined in globals.css)
- No arbitrary values unless absolutely necessary: prefer tailwind scale
- Extract repeated class groups to @apply in globals.css

## State Management
- Server state: React Query (TanStack Query) or Next.js server actions
- Form state: React Hook Form + Zod resolver
- UI state (modals, dropdowns): useState in the component or Zustand
- Global app state: Zustand store (only if truly global)

## Accessibility
- All images: meaningful alt text or alt="" if decorative
- Forms: labels associated with inputs (htmlFor/id or aria-label)
- Interactive elements: visible focus rings (never remove outline entirely)
- Modals: focus trap + ESC to close + aria-modal

## Dealership Brand Colours
- Primary: Deep navy #1a2744
- Accent: Gold/amber #c9a227
- Background: Off-white #f8f9fa
- Define these as CSS variables — never hardcode hex in components
