---
summary: Index of this repo's Architecture Decision Records
read_when:
  - looking for a past architectural decision
  - adding or changing an ADR
---

# Architecture Decision Records

| ADR | Title | Status |
|-----|-------|--------|
| [ADR-001](decisions/adr-001-deploy-via-myargus-subdomain.md) | Deploy via myargus subdomain | accepted |
| [ADR-002](decisions/adr-002-pnpm-global-cli-tools.md) | Adopt the account-wide pnpm policy (pointer to argus ADR-008) | accepted |
| [ADR-003](decisions/adr-003-data-model.md) | Initial data model (data layer superseded by ADR-005) | accepted |
| [ADR-004](decisions/adr-004-deploy-only-from-the-deploy-branch.md) | Production changes only from the deploy branch | accepted |
| [ADR-005](decisions/adr-005-d1-worker-behind-access.md) | Cloudflare D1 behind an Access-gated Worker (supersedes ADR-003's data layer) | accepted |
| [ADR-006](decisions/adr-006-read-only-byd-import-via-second-account.md) | Read-only BYD import through a second account (supersedes ADR-003's manual-only sessions; amended by atto/6: CarPlay triggers and the position; atto/8: charge start and stop from the BYD push channel; atto/43: a manual charge check) | accepted |
