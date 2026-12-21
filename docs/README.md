# Documentation

The map and index for everything under `docs/`. New here? Jump to your role below. Every
document is catalogued in [The full catalog](#the-full-catalog) with a one-line description.

> This index is kept honest by a test: `__tests__/docs-integrity.test.ts` fails if any document
> under `docs/` is not listed here, so a new doc cannot be added without a map entry.

## Start by your role

- **Adopting the platform** → [SETUP_AND_INTEGRATION](SETUP_AND_INTEGRATION.md), then
  [ENV_REFERENCE](ENV_REFERENCE.md).
- **Upgrading from v5.x** (v6.0.0, Sprint 7R close) → [MIGRATION_v5_to_v6](MIGRATION_v5_to_v6.md) — §1 is the deploy runbook. From v4.x → [MIGRATION_v4_to_v5](MIGRATION_v4_to_v5.md) first. From v3.x → [MIGRATION_v3_to_v4](MIGRATION_v3_to_v4.md) first; from v2.x → [MIGRATION_v2_to_v3](MIGRATION_v2_to_v3.md) first; from v1.x → [MIGRATION_v1_to_v2](MIGRATION_v1_to_v2.md) before that.
- **Building agents** → [AGENT_DELEGATION_GUIDE](AGENT_DELEGATION_GUIDE.md) +
  [AGENT_ARCHITECTURE](AGENT_ARCHITECTURE.md).
- **Understanding the architecture** → [TAD](TAD.md) →
  [PLATFORM_ARCHITECTURE](PLATFORM_ARCHITECTURE.md) → [adr/](adr/).
- **Operating it** → [DEPLOY_CONTAINER](DEPLOY_CONTAINER.md) (any host but Vercel),
  [ROTATION_RUNBOOK](ROTATION_RUNBOOK.md), [runbooks/jobs](runbooks/jobs.md) (background jobs),
  [runbooks/approvals-and-agents](runbooks/approvals-and-agents.md) (undecided approvals, the agent
  kill switch), [runbooks/accounts](runbooks/accounts.md) (a deletion request from a single sign-on
  account), [SECURITY_DEBT](SECURITY_DEBT.md).
- **What shipped** → [RELEASE_NOTES](RELEASE_NOTES.md), [GENAI_ROADMAP](GENAI_ROADMAP.md).

## Map

```mermaid
graph TD
    START([New here?<br/>Start with your role])

    subgraph GS["Getting Started"]
        SETUP[SETUP_AND_INTEGRATION<br/>adopt & sync the platform]
        ENV[ENV_REFERENCE<br/>every environment variable]
        MIG[MIGRATION_v1_to_v2<br/>upgrading from v1.x]
        MIG3[MIGRATION_v2_to_v3<br/>upgrading from v2.x]
        MIG4[MIGRATION_v3_to_v4<br/>upgrading from v3.x]
        MIG5[MIGRATION_v4_to_v5<br/>upgrading from v4.x]
        REL[RELEASE_NOTES<br/>what shipped, per release]
    end

    subgraph ARCH["Architecture"]
        TAD[TAD<br/>technical architecture + ADR index]
        PLAT[PLATFORM_ARCHITECTURE<br/>the layers]
        AGENT[AGENT_ARCHITECTURE<br/>agents + governed authority]
        AUX[AUX_DESIGN<br/>agent UX surface]
        ADR[(adr/ · 62 ADRs<br/>every decision + rationale)]
    end

    subgraph GUIDES["Developer Guides"]
        DELEG[AGENT_DELEGATION_GUIDE<br/>build agents on-behalf-of users]
        ROT[ROTATION_RUNBOOK<br/>operational runbook]
    end

    subgraph PRINCIPLES["Principles & Standards"]
        MAN[GENAI_MANIFESTO]
        OWASP[OWASP_CONTROLS]
        SUS[SUSTAINABILITY_CHECKLIST]
        ASSUR[ASSURANCE<br/>Adversarial Validation + audits/]
        LIGHT[LIGHTHOUSE]
    end

    subgraph PLANNING["Planning & Tracking"]
        ROAD[GENAI_ROADMAP<br/>capability map]
        ROADMAP[ROADMAP]
        PHASE[PHASE3/4/5_PLAN]
        TASKS[TASKS · SECURITY_DEBT<br/>tracked work + deferrals]
    end

    subgraph HISTORY["Assessments & History"]
        RAMPS[RAMPS_PHASE1-4_ASSESSMENT]
        SPRINT[SPRINT assessments + 3c designs]
        LEARN[ENGINEERING_LEARNINGS]
    end

    START -->|adopter| GS
    START -->|architect| ARCH
    START -->|agent builder| DELEG
    START -->|operator| ROT

    SETUP --> ENV
    SETUP --> ARCH
    DELEG --> ENV
    AGENT --> ADR
    TAD --> ADR
    MIG --> DELEG

    classDef start fill:#2563eb,stroke:#1e40af,color:#fff
    class START start
```

## The full catalog

### Getting Started

| Doc                                                  | What it is                                                                                                                                                                             |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [SETUP_AND_INTEGRATION.md](SETUP_AND_INTEGRATION.md) | Adopt the platform: zero-config boot → real backends → migrations → sync/inheritance.                                                                                                  |
| [KNOWLEDGE_BASES.md](KNOWLEDGE_BASES.md)             | Knowledge bases: isolation levels, scoping, and bringing your own store.                                                                                                               |
| [API_ERRORS.md](API_ERRORS.md)                       | Every API error code — HTTP status, message, params, what the caller should do. Generated (ADR-051).                                                                                   |
| [APP_API_ERRORS.md](APP_API_ERRORS.md)               | The consuming app's own `app.*` error codes (ADR-051 D1). Generated; consumer-owned — empty in platform-foundation.                                                                    |
| [ENV_REFERENCE.md](ENV_REFERENCE.md)                 | Every environment variable — purpose, required, default, values, incl. delegation keys.                                                                                                |
| [APP_ENV_REFERENCE.md](APP_ENV_REFERENCE.md)         | The consuming app's own settings and its per-environment provider choices. Consumer-owned — a template here.                                                                           |
| [APP_SECRET_USES.md](APP_SECRET_USES.md)             | The consuming app's own secret use sites (ADR-063), as `secret-uses.md` lists the platform's. Consumer-owned — empty in platform-foundation.                                           |
| [MIGRATION_v1_to_v2.md](MIGRATION_v1_to_v2.md)       | Upgrading from v1.x: the breaking rung-1 retirement + adoption steps.                                                                                                                  |
| [MIGRATION_v2_to_v3.md](MIGRATION_v2_to_v3.md)       | Upgrading from v2.x: stricter production boot, signed guests, coded errors, removed guest lifecycle.                                                                                   |
| [MIGRATION_v3_to_v4.md](MIGRATION_v3_to_v4.md)       | Upgrading from v3.x: required rate-limit store, route checks for verification and limits, stricter `/api/stream`.                                                                      |
| [MIGRATION_v5_to_v6.md](MIGRATION_v5_to_v6.md)       | Upgrading from v5.x (in progress, Sprint 7R): migrations 047–049, tenancy, direct Postgres, `CACHE_PROVIDER` required, UTC budget days, one age calculation.                           |
| [TENANCY_OPERATIONS.md](TENANCY_OPERATIONS.md)       | Operating tenants (ADR-053): database roles and connections, single and shared deployments, Cognito tenant attribute, operator console, lifecycle, moving to a new identity pool (§6). |
| [DEPLOY_CONTAINER.md](DEPLOY_CONTAINER.md)           | Deploying the container image (ADR-055): build, run, settings, the job worker, health, graceful shutdown, non-root, pinning the base image.                                            |
| [MIGRATION_v4_to_v5.md](MIGRATION_v4_to_v5.md)       | Upgrading from v4.x: durable stores required, fail-closed boot and audit, governed config only, new checks on your code.                                                               |
| [RELEASE_NOTES.md](RELEASE_NOTES.md)                 | What shipped, per release, newest first.                                                                                                                                               |

### Architecture

| Doc                                                  | What it is                                                                 |
| ---------------------------------------------------- | -------------------------------------------------------------------------- |
| [TAD.md](TAD.md)                                     | Technical Architecture Document — stack, layers, API inventory, ADR index. |
| [PLATFORM_ARCHITECTURE.md](PLATFORM_ARCHITECTURE.md) | The platform layers and how they compose.                                  |
| [AGENT_ARCHITECTURE.md](AGENT_ARCHITECTURE.md)       | Agent clusters, workflow, and the governed-authority layer.                |
| [AUX_DESIGN.md](AUX_DESIGN.md)                       | The agent user-experience surface.                                         |
| [adr/](adr/)                                         | 62 Architecture Decision Records — every decision and its rationale.       |

### Developer Guides

| Doc                                                                  | What it is                                                                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| [AGENT_DELEGATION_GUIDE.md](AGENT_DELEGATION_GUIDE.md)               | Build agents that act on a user's behalf (PKCE flow, token lifetime, failure reference).                           |
| [ROTATION_RUNBOOK.md](ROTATION_RUNBOOK.md)                           | Operational runbook for key/secret rotation.                                                                       |
| [AUDIO_CONVERSION.md](AUDIO_CONVERSION.md)                           | Audio in the browser (ADR-061): the checked WAV, converting, browsers, every failure.                              |
| [credential-register.json](credential-register.json)                 | Every credential this repository holds and when it expires (never a value); checked weekly (TASK-197).             |
| [secret-uses.md](secret-uses.md)                                     | Every place a secret's value leaves its `Secret` (ADR-063): the site, the file, what it sends where.               |
| [runbooks/jobs.md](runbooks/jobs.md)                                 | Background jobs (ADR-056): dead letters, stuck jobs, pausing a schedule, nothing runs.                             |
| [runbooks/approvals-and-agents.md](runbooks/approvals-and-agents.md) | Undecided approvals (a run whose outcome is unknown) and the agent kill switch (review 11).                        |
| [runbooks/accounts.md](runbooks/accounts.md)                         | A deletion request from a single sign-on account: confirmed with the person, erased under dual control (TASK-232). |
| [PORTABILITY.md](PORTABILITY.md)                                     | What the platform and its tests assume about the machine: PostgreSQL 17, the stack, locks, core counts.            |
| [JSON_BOUND.md](JSON_BOUND.md)                                       | The bound on every stored JSON value: its one definition, its measurements, every jsonb column.                    |
| [templates/](templates/)                                             | A consuming app's sync workflow and config, in the form the workflow-hygiene check accepts (TASK-160).             |

### Principles & Standards

| Doc                                                                | What it is                                                                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| [GENAI_MANIFESTO.md](GENAI_MANIFESTO.md)                           | The GenAI-native principles the platform is built on.                                                                    |
| [ASSURANCE.md](ASSURANCE.md)                                       | Adversarial Validation: what runs, when, what it proves; what is not done.                                               |
| [AI_ENGINEERING.md](AI_ENGINEERING.md)                             | How a change is reviewed before the owner sees it: the article it follows, risk tiers, the evidence, metrics (TASK-183). |
| [review-evals/](review-evals/README.md)                            | The reviewer's eval set: one case per real miss, and the scoring rubric.                                                 |
| [audits/](audits/)                                                 | The independent-review brief and each review's finding register.                                                         |
| [OWASP_CONTROLS.md](OWASP_CONTROLS.md)                             | OWASP Top 10 control mapping.                                                                                            |
| [COMPONENT_REGISTER.md](COMPONENT_REGISTER.md)                     | Every dependency and hosted service, with its licence verdict and exit path.                                             |
| [SUSTAINABILITY_CHECKLIST.md](SUSTAINABILITY_CHECKLIST.md)         | Sustainability review checklist.                                                                                         |
| [SUSTAINABILITY_REVIEW_PROMPT.md](SUSTAINABILITY_REVIEW_PROMPT.md) | The prompt used for sustainability reviews.                                                                              |
| [LIGHTHOUSE.md](LIGHTHOUSE.md)                                     | Lighthouse performance/accessibility guidance.                                                                           |

### Planning & Tracking

| Doc                                  | What it is                                                          |
| ------------------------------------ | ------------------------------------------------------------------- |
| [GENAI_ROADMAP.md](GENAI_ROADMAP.md) | The capability map — accomplished and forthcoming.                  |
| [ROADMAP.md](ROADMAP.md)             | High-level roadmap.                                                 |
| [PHASE3_PLAN.md](PHASE3_PLAN.md)     | Phase 3 plan.                                                       |
| [PHASE4_PLAN.md](PHASE4_PLAN.md)     | Phase 4 plan.                                                       |
| [PHASE5_PLAN.md](PHASE5_PLAN.md)     | Phase 5 plan (current phase).                                       |
| [TASKS.md](TASKS.md)                 | Task register — non-security functional work + deferrals.           |
| [SECURITY_DEBT.md](SECURITY_DEBT.md) | Consciously deferred security items, each with a plan and deadline. |

### Assessments & History

| Doc                                                                                          | What it is                                    |
| -------------------------------------------------------------------------------------------- | --------------------------------------------- |
| [RAMPS_PHASE1_ASSESSMENT.md](RAMPS_PHASE1_ASSESSMENT.md)                                     | RAMPS assessment — Phase 1.                   |
| [RAMPS_PHASE2_ASSESSMENT.md](RAMPS_PHASE2_ASSESSMENT.md)                                     | RAMPS assessment — Phase 2.                   |
| [RAMPS_PHASE3_ASSESSMENT.md](RAMPS_PHASE3_ASSESSMENT.md)                                     | RAMPS assessment — Phase 3.                   |
| [RAMPS_PHASE4_ASSESSMENT.md](RAMPS_PHASE4_ASSESSMENT.md)                                     | RAMPS assessment — Phase 4.                   |
| [SPRINT2_ASSESSMENT.md](SPRINT2_ASSESSMENT.md)                                               | Sprint 2 assessment.                          |
| [SPRINT3C_D_IDENTITY_RUNG2_DESIGN.md](SPRINT3C_D_IDENTITY_RUNG2_DESIGN.md)                   | Sprint 3c D — agent identity rung 2 design.   |
| [SPRINT3C_F_PER_ACCOUNT_RESTRICTION_DESIGN.md](SPRINT3C_F_PER_ACCOUNT_RESTRICTION_DESIGN.md) | Sprint 3c F — per-account restriction design. |
| [SPRINT3C_UX_GOVERNANCE_ADMIN_DESIGN.md](SPRINT3C_UX_GOVERNANCE_ADMIN_DESIGN.md)             | Sprint 3c UX — governance admin design.       |
| [ENGINEERING_LEARNINGS.md](ENGINEERING_LEARNINGS.md)                                         | Accumulated engineering lessons.              |

---

_This index is guarded by `__tests__/docs-integrity.test.ts`: every `.md` under `docs/` must
appear here, and the required adopter docs must exist. Add a doc, add its row._
