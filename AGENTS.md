# Mira — Development Instructions

## Project objective

Mira is an industry-agnostic, multi-tenant AI receptionist SaaS platform.

All supported business capabilities must be reusable across businesses and industries through configuration rather than business-specific code.

## Current project state

- Multi-tenancy has already been implemented.
- Business management endpoints already exist.
- Tenant authentication and API credential management already exist.
- Google Calendar integration and tenant-specific calendar selection already exist.
- Retell agent and phone number routing already exist.
- Business onboarding is currently performed manually.
- The business-facing frontend has not yet been developed.
- There are no production customers requiring legacy compatibility.
- Cambridge Plumbing is a disposable demo business.

## Architectural requirements

- Maintain one shared backend and canonical API contract.
- Do not create industry-specific or business-specific API endpoints.
- Do not hardcode services, pricing, policies or business identities.
- Preserve secure tenant isolation.
- Reuse existing functionality where appropriate.
- Refactor or remove obsolete implementations without maintaining unnecessary legacy compatibility.
- Use configuration-driven business capabilities.
- Perform pricing calculations deterministically in the backend, never through the language model.
- Retrieve business-specific facts from approved sources.
- Keep technical configuration and prompting hidden from business owners.

## Reference files

Read `docs/DEVELOPMENT_PLAN.md` as the primary development roadmap.

Cambridge Painting is a test case for universal functionality, not the basis of a painting-specific backend.

Sample prices and unapproved knowledge must never be treated as production business information.

## Future onboarding

The platform must eventually allow businesses to:

- Create an account.
- Select a subscription.
- Provide business information.
- Configure services and pricing.
- Select receptionist capabilities.
- Select a voice and phone number.
- Connect required integrations.
- Test and activate their receptionist.

Business owners should not need to write prompts, configure Retell workflows, manage API keys or understand backend infrastructure.

## Development workflow

- Work on one development phase at a time.
- Inspect relevant existing code before implementing changes.
- Avoid duplicating existing functionality.
- Add database migrations where required.
- Update API documentation when endpoints change.
- Add unit and integration tests for new functionality.
- Test cross-tenant data isolation.
- Run relevant automated tests before marking tasks complete.
- Update the development plan as tasks are completed.
- Document architectural decisions and unresolved issues.
- Do not begin subsequent phases without approval.