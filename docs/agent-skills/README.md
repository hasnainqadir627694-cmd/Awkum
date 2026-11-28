# AWKUM ClassHub — Agentic Skills Directory

This directory documents the **five approved Agentic Skill repositories** installed and configured for AWKUM ClassHub. This setup is strictly development tooling: it equips future AI coding sessions (in **Google AI Studio Build** and **Gemini CLI**) with verified engineering, Firebase, and UI/UX expertise without altering application source code, database schemas, or security rules.

---

## 1. Directory Layout

```text
.agents/
├── references/                     # Shared checklists referenced as ../../references/*.md by Addy Osmani skills
│   ├── accessibility-checklist.md
│   ├── definition-of-done.md
│   ├── observability-checklist.md
│   ├── orchestration-patterns.md
│   ├── performance-checklist.md
│   ├── security-checklist.md
│   └── testing-patterns.md
└── skills/                         # 17 installed skills across the 5 approved repositories
    ├── code-review-and-quality/    # Addy Osmani
    ├── debugging-and-error-recovery/
    ├── incremental-implementation/
    ├── planning-and-task-breakdown/
    ├── security-and-hardening/
    ├── test-driven-development/
    ├── firebase-auth-basics/       # Firebase Agent Skills
    ├── firebase-basics/
    ├── firebase-firestore/
    ├── firebase-hosting-basics/
    ├── firebase-security-rules-auditor/
    ├── firestore-rules-creation/
    ├── design-taste-frontend/      # Taste Skill (v2.5.1)
    ├── impeccable/                 # Impeccable (v4.9.0 + reference/ playbooks)
    ├── design-system/              # UI/UX Pro Max (curated sub-skill)
    ├── ui-styling/                 # UI/UX Pro Max (curated sub-skill)
    └── ui-ux-pro-max/              # UI/UX Pro Max (core search engine + CSV datasets)

docs/agent-skills/
├── README.md                       # This overview
├── installed-skills-manifest.md    # Exact SHAs, versions, exclusions, overlap policy, update guide
└── compatibility-notes.md          # AI Studio Build vs Gemini CLI & script runtime findings
```

---

## 2. How Agents Discover & Use These Skills

### In Google AI Studio Build
1. AI Studio automatically injects root `AGENTS.md` into every session prompt (`<user_rules>`).
2. `AGENTS.md` Section 3 lists the installed skill folders under `.agents/skills/` and requires reading relevant `SKILL.md` files before modifying code.
3. The agent opens `.agents/skills/<skill-name>/SKILL.md` (and any referenced `references/` / `reference/` / `../../references/` documents) via file tools and runs local helper scripts via `run_command` when needed.

### In Gemini CLI
- Gemini CLI natively scans `.agents/skills/` per the Agent Skills open standard and also honors `AGENTS.md` instructions.
- Because `impeccable` resides directly in `.agents/skills/impeccable/`, Gemini CLI discovers it cleanly without requiring duplicate files under `.gemini/skills/`.

---

## 3. Authority & Precedence Order

When a skill recommendation conflicts with project constraints, follow this strict order:

1. **System & Platform Security Policies** (including secret protection and tool confirmation gates)
2. **AWKUM ClassHub Authoritative Specifications**: `AGENTS.md`, `rules.md`, `DATA_MODEL.md`, `architecture.md`, `design.md`, and `firestore.rules`
3. **Explicit User Task Scope** (e.g., preserving mobile UI during desktop changes, RBAC boundaries, no-fake-data rule)
4. **Installed Skills** (`.agents/skills/*/SKILL.md`)

---

## 4. Key Executable Utilities

- **UI/UX Pro Max Search CLI** (Python 3 standard library only, offline):
  ```bash
  python3 .agents/skills/ui-ux-pro-max/scripts/search.py "<query>" --domain <ux|style|color|typography|chart|icons>
  python3 .agents/skills/ui-ux-pro-max/scripts/search.py "<query>" --stack react
  ```
- **Design System Token Scripts** (`.agents/skills/design-system/scripts/`): `generate-tokens.cjs`, `validate-tokens.cjs`
- **Other Repo Scripts**: See `compatibility-notes.md` for details on Node/browser-dependent scripts in `design-taste-frontend/scripts/` and `impeccable/scripts/`.

---

## 5. Related Documents

- [`installed-skills-manifest.md`](./installed-skills-manifest.md) — Exact commit SHAs, installed vs. excluded skills, overlap rules, and safe upgrade steps.
- [`compatibility-notes.md`](./compatibility-notes.md) — Verified compatibility matrix for Google AI Studio Build, Gemini CLI, Python/Node tooling, hooks, and browser-dependent checks.
