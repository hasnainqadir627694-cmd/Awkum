# Installed Agentic Skills Manifest — AWKUM ClassHub

**Last Verified:** 2026-11-13  
**Approved Repositories Installed:** 5 of 5 (No unapproved repositories installed)  
**Total Installed Skills:** 17 under `.agents/skills/` (+ 7 shared reference checklists under `.agents/references/`)

---

## 1. Repository & Skill Inventory

| # | Repository | Official GitHub URL | Commit SHA & Version/Date | Installed Skills | Install Method |
| :-: | :--- | :--- | :--- | :--- | :--- |
| **1** | **Firebase Agent Skills** | `https://github.com/firebase/agent-skills` | `99954a30898bb5ddc8152ee10e124dc3b4106bf7` (2026-11-09) | `firebase-basics`, `firebase-auth-basics`, `firebase-firestore`, `firestore-rules-creation`, `firebase-security-rules-auditor`, `firebase-hosting-basics` | Audited clone; selective copy of 6 stack-relevant skills into `.agents/skills/` |
| **2** | **Addy Osmani Agent Skills** | `https://github.com/addyosmani/agent-skills` | `301b02b12bff98e4688e6984af6556802322bbde` (2026-11-01) | `test-driven-development`, `code-review-and-quality`, `planning-and-task-breakdown`, `debugging-and-error-recovery`, `incremental-implementation`, `security-and-hardening` (+ `.agents/references/*`) | Audited clone; selective copy of 6 core workflow skills + shared `references/` into `.agents/` |
| **3** | **Taste Skill** | `https://github.com/Leonxlnx/taste-skill` | `f6b76575f949707b4e3c37cd86cb44b0b98643e8` (`tasteskill 2.5.1`, 2026-11-07) | `design-taste-frontend` | Audited clone; copied `skills/taste-skill` to `.agents/skills/design-taste-frontend` |
| **4** | **Impeccable** | `https://github.com/pbakaus/impeccable` | `c4cd1924c389f68d37c687d9c2bbf13f12547c41` (`v4.9.0`, 2026-11-12) | `impeccable` (unified bundle with 24+ `reference/*.md` command playbooks) | Audited clone; copied `.agents/skills/impeccable` into `.agents/skills/impeccable` |
| **5** | **UI/UX Pro Max** | `https://github.com/nextlevelbuilder/ui-ux-pro-max-skill` | `6ae86f61f520d6ca229d2f40e070410638c908c5` (CLI `v2.5.0`, 2026-11-10) | `ui-ux-pro-max`, `ui-styling`, `design-system` | Official template installer (`cli/src/index.ts init --ai universal`), then pruned 4 off-scope marketing/slide sub-skills |

---

## 2. Detailed Per-Repository Breakdown

### Repository 1 — Firebase Agent Skills
- **Path(s):**
  - `.agents/skills/firebase-basics/SKILL.md`
  - `.agents/skills/firebase-auth-basics/SKILL.md`
  - `.agents/skills/firebase-firestore/SKILL.md`
  - `.agents/skills/firestore-rules-creation/SKILL.md`
  - `.agents/skills/firebase-security-rules-auditor/SKILL.md`
  - `.agents/skills/firebase-hosting-basics/SKILL.md`
- **Purpose:** Firebase project setup, Firebase Authentication, Firestore data modeling & queries, authoring least-privilege `firestore.rules`, auditing security rules, and Hosting deployment practices.
- **Dependencies:** `firebase-tools` via `npx -y firebase-tools@latest` when executing CLI commands (optional; reference guides work statically).
- **Compatibility Status:** `SKILL.md` and local `references/` files verified readable in AI Studio & Gemini CLI. Note: References inside `firebase-firestore` that mention delegating to a `firestore-rules-author` subagent fall back cleanly to `firestore-rules-creation` (already documented in `SKILL.md` lines 24–26) when subagent delegation is unavailable.
- **Intentionally Excluded Skills (8):**
  - `extension-to-functions-codebase`, `firebase-ai-logic-basics`, `firebase-analytics`, `firebase-app-hosting-basics`, `firebase-crashlytics`, `firebase-data-connect-basics`, `firebase-remote-config-basics`, `xcode-project-setup` — excluded because AWKUM ClassHub uses React/Vite + Express + Firebase Auth + Firestore + standard Firebase Hosting (no iOS/Xcode, Data Connect SQL, AI Logic, or Remote Config).

### Repository 2 — Addy Osmani Agent Skills
- **Path(s):**
  - `.agents/skills/planning-and-task-breakdown/SKILL.md`
  - `.agents/skills/incremental-implementation/SKILL.md`
  - `.agents/skills/test-driven-development/SKILL.md`
  - `.agents/skills/debugging-and-error-recovery/SKILL.md`
  - `.agents/skills/security-and-hardening/SKILL.md`
  - `.agents/skills/code-review-and-quality/SKILL.md`
  - `.agents/references/` (`accessibility-checklist.md`, `definition-of-done.md`, `observability-checklist.md`, `orchestration-patterns.md`, `performance-checklist.md`, `security-checklist.md`, `testing-patterns.md`)
- **Purpose:** Structured task breakdown, incremental diffs, red-green-refactor TDD, root-cause bug reproduction, OWASP/RBAC security hardening, and rigorous code review.
- **Dependencies:** None for core playbooks; browser-verification sections assume Playwright/DevTools MCP when available.
- **Compatibility Status:** All `../../references/<file>.md` links and `security-and-hardening/references/hardening-patterns.md` verified resolving cleanly via `.agents/references/`.
- **Intentionally Excluded Skills (19):**
  - `api-and-interface-design`, `browser-testing-with-devtools`, `ci-cd-and-automation`, `code-simplification`, `constraint-driven-development`, `context-engineering`, `deprecation-and-migration`, `documentation-and-adrs`, `doubt-driven-development`, `frontend-ui-engineering`, `git-workflow-and-versioning`, `idea-refine`, `interview-me`, `observability-and-instrumentation`, `performance-optimization`, `shipping-and-launch`, `source-driven-development`, `spec-driven-development`, `using-agent-skills` — excluded to keep `.agents/skills/` lean and prevent `frontend-ui-engineering` from duplicating the dedicated UI skill trio.

### Repository 3 — Taste Skill
- **Path:** `.agents/skills/design-taste-frontend/SKILL.md` (+ `references/`, `library/`, `assets/`, `scripts/`)
- **Purpose:** Anti-slop frontend aesthetic discipline, visual hierarchy, equal content edges, layout craft, and micro-interaction restraint.
- **Dependencies:** Core `SKILL.md` and `references/` are plain Markdown. Optional verification scripts (`scripts/*.mjs`) require Node 22+ (present: `v22.23.2`) plus a local Chrome/Edge/Chromium browser (not installed in this container).
- **Compatibility Status:** Markdown instructions, `references/`, `library/`, and `assets/` are fully readable in AI Studio & Gemini CLI. Automated `Stop` hook (`gate.mjs`) and headless browser screenshot scripts cannot execute in AI Studio or without Chromium.
- **Upstream Version & Exclusion Note:**
  - The prompt requested the stable V1 release where supported. Inspection of `Leonxlnx/taste-skill` (`README.md`, "Moved skills") confirmed upstream moved `design-taste-frontend-v1` and `design-taste-frontend-v2-experimental` into a separate repository (`Leonxlnx/taste-skill-classics`). Because only the five approved repositories may be installed, `design-taste-frontend` (`tasteskill 2.5.1`, the sole stable skill shipped inside `Leonxlnx/taste-skill`) was installed, and no experimental version or 6th repository was added.

### Repository 4 — Impeccable
- **Path:** `.agents/skills/impeccable/SKILL.md` (+ `reference/`, `agents/`, `scripts/`)
- **Purpose:** Structured design QA, heuristic UX critique (`critique.md`), technical audits (`audit.md`), final polish (`polish.md`), typography (`typeset.md`), spacing/layout (`layout.md`), responsive adaptation (`adapt.md`), edge-case hardening (`harden.md`), microcopy clarity (`clarify.md`), and UI performance (`optimize.md`).
- **Dependencies:** `SKILL.md`, `reference/*.md`, and `reference/craft-floor.md` require zero runtime dependencies. Optional `.agents/skills/impeccable/scripts/impeccable` shell launcher downloads a Rust binary to `~/.impeccable/bin/` on first run; `live-browser.js` requires Chromium.
- **Compatibility Status:** Unified `.agents/skills/impeccable/` layout avoids duplicate `.gemini/skills/impeccable/` installation (Gemini CLI scans `.agents/skills/` directly) and omits `.gemini/settings.json` hooks that expect local Gemini hook execution. In AI Studio, invoke playbooks by reading `.agents/skills/impeccable/SKILL.md` and `.agents/skills/impeccable/reference/<command>.md`.

### Repository 5 — UI/UX Pro Max
- **Path(s):**
  - `.agents/skills/ui-ux-pro-max/SKILL.md` (+ `data/`, `scripts/search.py`)
  - `.agents/skills/ui-styling/SKILL.md` (+ `references/`, `scripts/`)
  - `.agents/skills/design-system/SKILL.md` (+ `references/`, `scripts/`, `templates/`)
- **Purpose:** Offline searchable design-system intelligence (`scripts/search.py` over CSV datasets for UX guidelines, palettes, font pairings, charts, icons, and React/Tailwind stack rules), Tailwind responsive/accessibility references, and three-layer design token guidance.
- **Dependencies:** Python 3 standard library only (`python3` verified working). Zero packages added to ClassHub's `package.json`.
- **Compatibility Status:** `python3 .agents/skills/ui-ux-pro-max/scripts/search.py` executed and verified directly from `/app/applet`. Note: The published npm package `ui-ux-pro-max-cli@2.15.0` lacked `--dry-run` and `universal` options present in repo HEAD (`v2.5.0`), so the official universal installer was run directly from the audited cloned repository (`cli/src/index.ts init --ai universal`).
- **Intentionally Pruned Sub-Skills (4):**
  - `banner-design`, `brand`, `design`, `slides` — installed alongside `ui-ux-pro-max` by `uipro init --ai universal`, then pruned because marketing/social banners, corporate logo generators, and HTML presentation slide decks are out of scope for AWKUM ClassHub (`ui-ux-pro-max/SKILL.md` has zero dependencies on them).

---

## 3. Overlapping Responsibilities & Resolution Policy

| Domain | Overlapping Skills | Resolution Rule for AWKUM ClassHub |
| :--- | :--- | :--- |
| **UI Direction, Tokens & QA** | `design-taste-frontend`, `impeccable`, `ui-ux-pro-max`, `ui-styling`, `design-system` | 1. **`design.md` is authoritative** for ClassHub's palette (`#F8F0E5`, `#FFF9F1`, `#493222`, `#38271C`, `#668064`, `#C84B31`), typography, and mobile viewport invariants.<br>2. Use **`ui-ux-pro-max`** / **`ui-styling`** / **`design-system`** for targeted UX, responsive Tailwind, accessibility, and token structure lookups.<br>3. Use **`design-taste-frontend`** for anti-slop layout discipline and visual restraint.<br>4. Use **`impeccable`** (`Operate` mode + `craft-floor.md`) to audit, critique, and polish existing screens without inventing a new theme.<br>5. Ignore `shadcn` install commands in `ui-styling` unless explicitly requested. |
| **Security & Rules** | `security-and-hardening`, `firestore-rules-creation`, `firebase-security-rules-auditor` | Use `security-and-hardening` for Express/React/input boundaries (`server.ts`, Cloudinary, auth headers) and the two Firebase rules skills specifically for `firestore.rules`. |
| **Planning & Execution** | `planning-and-task-breakdown`, `incremental-implementation`, `test-driven-development`, `debugging-and-error-recovery`, `code-review-and-quality` | Follow sequentially: plan (`planning-and-task-breakdown`) -> reproduce/test (`test-driven-development` / `debugging-and-error-recovery`) -> implement minimally (`incremental-implementation`) -> review (`code-review-and-quality`). |

---

## 4. Maintenance & Safe Update Procedure

When updating any of these 5 skill repositories in the future:

1. Clone the upstream repository into a temporary directory (e.g., `/tmp/skill-update`) and record the new commit SHA.
2. Inspect diffs for new dependencies, hooks, or breaking relative path changes before copying into `.agents/skills/`.
3. For Addy Osmani skills, also refresh `.agents/references/` so `../../references/*.md` stays synchronized.
4. For UI/UX Pro Max, regenerate `.agents/skills/ui-ux-pro-max/` via `--ai universal --force` in an isolated step and re-prune off-scope sub-skills (`banner-design`, `brand`, `design`, `slides`) if unneeded.
5. Verify zero broken markdown/`references/` paths, update commit SHAs and dates in this manifest, and run `npm run lint` + `npm run build` to confirm application code remains unaffected.
