# Agentic Skills Compatibility Notes — Google AI Studio & Gemini CLI

**Last Verified:** 2026-11-13  
**Environment Audited:** Node `v22.23.2`, `npm`, `bun`, `python3`, `git 2.34.1`, `curl`; **no Chromium/Chrome/Firefox browser binary installed**

---

## 1. Skill Discovery Matrix

| Capability | Google AI Studio Build | Gemini CLI | Notes |
| :--- | :--- | :--- | :--- |
| **Root `AGENTS.md` auto-injection** | Supported (Automatic) | Supported (Automatic) | AI Studio injects `/AGENTS.md` into `<user_rules>` on every turn. Section 3 directs agents to read `.agents/skills/`. |
| **`.agents/skills/*/SKILL.md` scanning** | Manual via file tools (`list_dir`, `view_file`) | Native (Automatic) | Verified: AI Studio's built-in `<skills>` list only injects `/skills/system_skills/`, so project skills rely on `AGENTS.md` Section 3 + `view_file`. |
| **Shared `.agents/references/*.md` paths** | Verified Readable (`view_file`) | Verified Readable | Addy Osmani skills use `../../references/<file>.md`, which resolves identically from `.agents/skills/<skill>/SKILL.md` to `.agents/references/`. |
| **Duplicate `.gemini/skills/` directories** | Avoided | Not Needed | Gemini CLI scans `.agents/skills/` natively; keeping a single canonical tree under `.agents/skills/` prevents drift and duplication. |

---

## 2. Per-Repository Runtime & Tooling Notes

### A. UI/UX Pro Max (`search.py`)
- **Status:** **Verified working** in this runtime via `python3 .agents/skills/ui-ux-pro-max/scripts/search.py "<query>" --design-system`.
- **Requirements:** Python 3 standard library only (no pip installs, no network calls).
- **Installer Note:** The published npm package `ui-ux-pro-max-cli@2.15.0` differed from HEAD `cli/package.json` (`v2.5.0`) and lacked `--dry-run` / `--ai universal`. Installing directly from the audited repo's `cli/src/index.ts init --ai universal` (using temporary `/tmp` CLI deps, cleaned up afterward) produced clean `.agents/skills/ui-ux-pro-max/` paths without touching ClassHub's `package.json`.

### B. Impeccable (`v4.9.0`)
- **Status:** **Markdown playbooks (`SKILL.md` + `reference/*.md`) verified readable**.
- **Slash Commands & Hooks:** Commands like `/audit`, `/critique`, `/polish`, and Gemini `BeforeTool`/`AfterAgent` hooks (`.gemini/settings.json`) are Gemini CLI harness features and were intentionally not configured in `.gemini/settings.json`. In AI Studio, invoke the same workflows by reading `.agents/skills/impeccable/reference/<command>.md` and `reference/craft-floor.md`.
- **Binary Launcher (`scripts/impeccable`):** On first run, `scripts/impeccable` downloads a platform-specific Rust engine binary into `~/.impeccable/bin/` (verifying checksums against `scripts/engine-checksums.txt`). If restricted or offline, `SKILL.md` explicitly instructs agents to fall back to reading project context (`design.md`, `rules.md`, `reference/craft-floor.md`) directly.
- **Browser Live Mode (`live-browser.js`):** Requires a local Chrome/Chromium executable; unavailable in this container.

### C. Taste Skill (`design-taste-frontend` `v2.5.1`)
- **Status:** **Core rules (`SKILL.md`), `references/`, `library/`, and `assets/` verified readable**.
- **Claude `Stop` Hook:** The YAML frontmatter defines a Claude Code `Stop` hook pointing to `.agents/skills/design-taste-frontend/scripts/gate.mjs`. AI Studio Build and Gemini CLI do not execute Claude `Stop` hooks automatically.
- **Browser Check Scripts (`scripts/start.mjs`, `shoot.mjs`, `gate.mjs`, `consistency.mjs`):** Require Node 22+ (available) and Chrome/Edge/Chromium (not installed in this container). Visual checks must therefore be done via static/code inspection and live preview inspection by the user until headless Chromium is present.

### D. Firebase Agent Skills
- **Status:** **All 6 `SKILL.md` files and `references/` guides verified readable**.
- **CLI Commands:** Commands referencing `npx -y firebase-tools@latest` require an authenticated Firebase CLI session if run directly. Inside AI Studio, always follow platform Firebase provisioning/rules-deployment tools when interactive setup is required, and never weaken `firestore.rules`.
- **Subagent Note:** `firebase-firestore/SKILL.md` mentions delegating to a `firestore-rules-author` subagent when supported; when unavailable (as in standard single-agent AI Studio Build runs), it instructs falling back to `firestore-rules-creation` directly.

### E. Addy Osmani Agent Skills
- **Status:** **All 6 `SKILL.md` files and 7 shared `.agents/references/*.md` files verified readable**.
- **Browser MCP Note:** References to Chrome DevTools MCP (`test-driven-development`) do not apply when Chrome/DevTools MCP is absent; substitute Vitest/unit tests (`npm run lint`, `npm run build`, Express API tests) where applicable.

---

## 3. Impact on AWKUM ClassHub Application & Build

- **Application Code (`src/`, `server.ts`, `firestore.rules`, `firebase.json`):** Untouched.
- **Project Dependencies (`package.json`, `bun.lock`):** Untouched.
- **Build & Type Check (`npm run lint`, `npm run build`):** Zero added compilation or bundle overhead because `.agents/` and `docs/` are outside Vite/TypeScript build inputs (`src/`).
