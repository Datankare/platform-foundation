# Technical Architecture Document (TAD)

**Project:** Platform Foundation — Reusable Platform Template
**Version:** 2.4.0
**Date:** September 2026
**Status:** Approved
**Repository:** github.com/Datankare/platform-foundation

---

## Purpose

Platform Foundation is a reusable platform template. All security
primitives, architectural patterns, and platform infrastructure are
established here first, then propagated to consumer applications.
Never the reverse.

## Architecture layers

```
Consumer application (product code, own vocabulary)
        │  inherits + syncs from ▼
┌─────────────────────────────────────────────────────────────┐
│  Application & agentic-workflow framework (ADR-028/029/031)  │
│  durable trajectories · budgets · proposals · held actions   │
│  · approve/resume · effect ledger · three-valued outcomes    │
├─────────────────────────────────────────────────────────────┤
│  Agents (ADR-022/030): input · processing · social clusters  │
├─────────────────────────────────────────────────────────────┤
│  Governed authority (ADR-033/034/035): two-principal check · │
│  trusted-agent registry · attested delegation · per-account  │
│  restriction · GenAI-native governance admin                 │
├─────────────────────────────────────────────────────────────┤
│  Platform services: Auth · AI · Safety/Moderation · Social · │
│  Language/Voice · Embedding/RAG · Realtime — all providers   │
├─────────────────────────────────────────────────────────────┤
│  Observability: traces · metrics · Sentry · append-only audit│
├─────────────────────────────────────────────────────────────┤
│  Data: Supabase · pgvector · ltree · migrations              │
└─────────────────────────────────────────────────────────────┘
```

For the agent and governance layers in depth see `docs/AGENT_ARCHITECTURE.md`; for how a
consumer adopts and syncs, `docs/SETUP_AND_INTEGRATION.md`.

## Stack

| Layer                   | Technology            | Notes                                                              |
| ----------------------- | --------------------- | ------------------------------------------------------------------ |
| Framework               | Next.js 16.2          | App Router, serverless API routes                                  |
| UI                      | React 19              |                                                                    |
| Language                | TypeScript 5 (strict) | strict: true                                                       |
| Styling                 | Tailwind CSS 4        | Utility-first                                                      |
| LLM                     | Anthropic Claude API  | Haiku + Sonnet; provider-swappable                                 |
| Auth                    | AWS Cognito           | provider-swappable (mock default)                                  |
| Data                    | Supabase (Postgres)   | pgvector, ltree, RLS                                               |
| Cache                   | Upstash Redis         | provider-swappable (memory default)                                |
| Translation / TTS / STT | Google Cloud          | provider-swappable (mock default)                                  |
| Song ID                 | ACRCloud              | provider-swappable (mock default)                                  |
| Errors                  | Sentry                | provider-swappable (noop default)                                  |
| Hosting                 | Vercel                | 3 environments (dev/staging/prod)                                  |
| CI/CD                   | GitHub Actions        | Continuous Confidence pipeline (audit/type/lint/format/test/build) |

Every external dependency is a swappable provider defaulting to a mock/in-memory
implementation, so the platform boots and tests pass with no configuration. See
`docs/ENV_REFERENCE.md`.

## Security Architecture

### OWASP Top 10 Compliance — see ADR-009 for full mapping

- **A02** ✅ — X-Goog-Api-Key header only, never URL params
- **A03** ✅ — sanitizeForPrompt() at all LLM input surfaces
- **A05** ✅ — CSP + security headers in next.config.ts
- **A09** ✅ — lib/logger.ts structured logging platform-wide
- **A01, A04, A07** ⏳ — Phase 1

### Security Primitives

- `lib/logger.ts` — structured JSON logging, 5 levels, runtime-configurable
- `lib/sanitize.ts` — prompt injection defense, log sanitization

## API Inventory

Grouped by area (38 routes). All mutating routes are auth-guarded; admin routes require the
relevant admin permission; agent routes are governed by the two-principal check.

**Core**

- `GET /api/health` — liveness (no key presence exposed)
- `POST /api/process` — text → safety → translate → TTS
- `POST /api/stream` — streaming pipeline: the assistant page (`/assistant`) asks it, a signed-in
  user's question, the answer streamed (TASK-211)

**Auth** — `/api/auth/*`: sign-in, sign-up, sign-out, guest, verify-email,
resend-verification, forgot-password, confirm-forgot-password, mfa-challenge,
new-password-challenge

**Agent** — `GET /api/agent/capabilities` (goal discovery); agent invocation flows through the
process/stream routes under the governed authority layer; delegation consent/token endpoints
are consumer-side (see AGENT_DELEGATION_GUIDE)

**Admin (GenAI-native governance)** — `/api/admin/*`:

- AI command bar: `ai`, `ai/execute` (plan → confirm → execute)
- Governance panels: `agent-registry`, `approval-policy`, `capabilities`,
  `capability-mapping`, `per-account`
- Platform: `config`, `config-ai`, `config-ai/execute`, `roles`, `users`, `entitlements`,
  `password-policy`, `audit`, `gdpr`

**Moderation** — `/api/moderation/*`: `appeals`, `appeals/[id]`, `review`, `review/[id]`,
`review/[id]/assist`

## ADR Index

| ADR     | Title                                                          |
| ------- | -------------------------------------------------------------- |
| ADR-001 | Platform / Game Layer Separation                               |
| ADR-002 | Next.js + React Stack                                          |
| ADR-003 | GenAI-Native Architecture                                      |
| ADR-004 | Four Governing Principles                                      |
| ADR-005 | Content Safety Architecture                                    |
| ADR-006 | Database Architecture                                          |
| ADR-007 | Monorepo Structure                                             |
| ADR-008 | Input Pipeline Architecture                                    |
| ADR-009 | Security Standards & OWASP Compliance                          |
| ADR-010 | OWASP Controls                                                 |
| ADR-011 | Security Headers                                               |
| ADR-012 | Auth Architecture                                              |
| ADR-013 | Role Hierarchy                                                 |
| ADR-014 | Observability Architecture                                     |
| ADR-015 | GenAI-Native Stack                                             |
| ADR-016 | Content Safety Architecture                                    |
| ADR-017 | GenAI-Native Surface Map                                       |
| ADR-018 | Realtime Architecture                                          |
| ADR-019 | Voice Pipeline Architecture                                    |
| ADR-020 | Song Identification                                            |
| ADR-021 | Social System Architecture                                     |
| ADR-022 | Agent Runtime Architecture                                     |
| ADR-023 | RAG Architecture                                               |
| ADR-024 | Human Review & Appeals                                         |
| ADR-025 | Reviewer Assist                                                |
| ADR-026 | Database Reconciliation                                        |
| ADR-027 | Provider Conformance Kits                                      |
| ADR-028 | Application Framework                                          |
| ADR-029 | Agentic Workflow Framework                                     |
| ADR-030 | Agent User Experience                                          |
| ADR-031 | Action Identity & Lifecycle                                    |
| ADR-032 | Bundle-Safe Singletons                                         |
| ADR-033 | Agent Identity (rung 2 — attested delegation)                  |
| ADR-034 | Per-Account Feature Restriction                                |
| ADR-035 | GenAI-Native Governance Admin                                  |
| ADR-036 | Adaptive Behavior Framework                                    |
| ADR-037 | Dynamic Content Generation Framework                           |
| ADR-038 | Prompt Evaluation Harness                                      |
| ADR-039 | Agent Registry Unification                                     |
| ADR-040 | Held-Action & Dual-Control Admin                               |
| ADR-041 | Escalation SLA & Remedial Action                               |
| ADR-042 | Application-Specific RAG & Knowledge Bases                     |
| ADR-043 | UGC Input-Surface Screening                                    |
| ADR-044 | Multimodal Provider Interface                                  |
| ADR-045 | Governed Image Generation                                      |
| ADR-046 | Multimodal Content Safety                                      |
| ADR-047 | Multimodal Provenance & Synthetic-Media Det.                   |
| ADR-048 | Governed Agent Budget & Durability Config                      |
| ADR-049 | Activity Session Durability & Ownership                        |
| ADR-050 | Deployment Environment Contract                                |
| ADR-051 | Codes and Messages — One Translatable Catalog                  |
| ADR-052 | Rate Limiting — One Shared, Swappable Limiter                  |
| ADR-053 | Tenancy — One Codebase, Shared or Dedicated                    |
| ADR-054 | The Foundation Core and Optional Product Modules               |
| ADR-055 | Deploy Anywhere — One Container Image, Any Host                |
| ADR-056 | Operations Baseline                                            |
| ADR-057 | Server-Side Sessions — the Browser Holds No Token              |
| ADR-058 | One Bound on Every Stored JSON Value, Enforced by the Database |
| ADR-059 | An Agent Trajectory's Steps as Rows                            |
| ADR-060 | An Account Is Erased in One Stage, Completely, by Construction |
| ADR-061 | Audio in the Browser — One Strictly Checked WAV                |
| ADR-062 | Class Identity Across Module Copies                            |
| ADR-063 | No Secret Reaches a Browser, by Construction                   |

---

_Confidential & Proprietary — Datankare — March 2026_

_Last reviewed: October 24, 2026 (Sprint 7R close — ADR-053, ADR-054, ADR-055, ADR-056 Accepted; PF v6.0.0)_

_Previously reviewed: October 2026 (Sprint 7R entry gate — ADR-053 tenancy, ADR-054 core/modules, ADR-055 deploy anywhere, ADR-056 operations baseline, all Proposed; server code to reach Postgres directly)_

_Last reviewed: October 2026 (Sprint 7A close — ADR-050 Accepted, PF v3.0.0; ADR-051 Proposed until Sprint 7B; schema baseline + migration replay)_

_Last reviewed: September 2026 (Sprint 6.5 open — ADR-048 (governed agent budget & durability config) reserved as Proposed and indexed; a maintenance / governance-hardening sprint inserted between Sprint 6 and Sprint 7; prior: Sprint 6 close, ADR-044/045/046/047 Accepted, PF v2.4.0)_
