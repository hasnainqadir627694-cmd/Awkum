# Instructions for Future AI Coding Sessions — AWKUM ClassHub

**Target Audience: LLM Coding Agents & Senior Engineers**  
*Document Version: 2.1 · Status: Mandatory System Directive*

---

## 1. Golden Rules for Automated Coding Agents

1. **Read Before Modifying**:
   Before modifying any file or proposing architecture changes, read:
   - `rules.md` (Mandatory engineering invariants and security constraints).
   - `architecture.md` (System map, component relationships, data flows).
   - `design.md` (Design system tokens, color hex codes, viewport ergonomics).
   - `DATA_MODEL.md` (Firestore collection schemas and field names).

2. **Inspect Existing Implementations First**:
   Always inspect real source files before assuming how a feature works. Never invent parallel contexts, duplicate services, or duplicate database collections.

3. **Strict No-Fake-Data Rule**:
   - **Never populate operational screens with fabricated users, random rosters, dummy reports, or mock percentages**.
   - If records are absent, display an informative **empty state** (e.g., *"No students are assigned to this class yet"*).
   - Never use `Math.random()` or hardcoded arrays to fake live university data.

4. **Configurable Academic Data**:
   - Subjects, classes, sections, and teacher assignments must be configurable data entities.
   - **Never hardcode a universal list of six subjects or fixed teacher mappings into application logic or design specifications**.

5. **Single Daily Whole-Class Attendance Record**:
   - Attendance is strictly recorded **once per class/section per calendar day**.
   - **Never create separate daily attendance records for individual subjects**.

6. **Dual-Experience Model for Class Representatives**:
   - An account granted CR access retains their Student role (`roles: ['student', 'cr']`).
   - The Student Portal must remain completely accessible to the CR.
   - The CR switches between Student Portal and CR Workspace without logging out.

7. **Never Weaken Security Rules**:
   - Never change `firestore.rules` to open permissions (e.g. `allow read, write: if true;`) to bypass errors.
   - Fix the client query, role resolution, or backend validation instead.

8. **Secret Discipline**:
   - Never expose `CLOUDINARY_API_SECRET` or service account keys in frontend bundles or commit them to Git.
   - Keep `.env.example` synchronized with safe placeholder values.

---

## 2. Standard Change Checklist

When working on any task in this repository:
1. **Locate & Read**: Identify the affected files and their imports.
2. **Implement Minimally & Safely**: Preserve existing functionality. Avoid unrelated refactors.
3. **Verify Type Safety**: Run `npm run lint` (`tsc --noEmit`) to verify zero TypeScript errors.
4. **Verify Compilation**: Run `npm run build` (`vite build`) to confirm production compilation.
5. **Update Documentation**: If you change or add an API, database collection, or workflow, update `DATA_MODEL.md`, `API_REFERENCE.md`, `CHANGELOG.md`, and `architecture.md`.
6. **Report Honestly**: State exactly what was changed, what was verified, and what remains untested.

---

## 3. AGENT SKILL DISCOVERY AND USAGE POLICY

AWKUM ClassHub maintains **17 curated project skills** sourced from five approved repositories under `.agents/skills/` (with shared checklists in `.agents/references/`). Full inventory, commit SHAs, exclusions, and compatibility notes live in `docs/agent-skills/`.

### Mandatory Rules for Coding Agents

1. **Discover and Read Before Building**: At the start of any development task, check `.agents/skills/` and read the relevant `<skill>/SKILL.md` file(s) before designing or editing code.
2. **Follow Skill Reference Chains**: Read referenced files in a skill's `references/` or `reference/` directory (or `.agents/references/` via `../../references/`) when the skill's workflow requires them.
3. **Project Invariants Always Win**: Never let a skill override `AGENTS.md`, `rules.md`, `DATA_MODEL.md`, `architecture.md`, `design.md`, or `firestore.rules`. Project rules take absolute precedence.
4. **Firebase Infrastructure**: Use `firebase-basics`, `firebase-auth-basics`, `firebase-firestore`, `firestore-rules-creation`, `firebase-security-rules-auditor`, and `firebase-hosting-basics` whenever modifying Authentication, Firestore schemas/queries, `firestore.rules`, or Hosting configuration.
5. **Engineering Discipline**: Use `planning-and-task-breakdown`, `incremental-implementation`, `test-driven-development`, `debugging-and-error-recovery`, `security-and-hardening`, and `code-review-and-quality` for structured planning, minimal diffs, bug reproduction, RBAC/input hardening, and pre-completion review.
6. **Complementary UI/UX Workflow**: Combine the three UI skill groups cleanly by role without clashing:
   - **`ui-ux-pro-max` / `ui-styling` / `design-system`**: Use for structured design-token architecture, Tailwind CSS responsive/accessibility patterns, and searchable palette/typography/UX queries (`python3 .agents/skills/ui-ux-pro-max/scripts/search.py ...`).
   - **`design-taste-frontend`**: Use for layout restraint, hierarchy, visual craft, and eliminating generic "AI-slop" templates.
   - **`impeccable`**: Use `reference/craft-floor.md` plus targeted critique/audit/polish playbooks (`critique`, `audit`, `polish`, `layout`, `typeset`, `adapt`, `harden`, `clarify`, `optimize`) in **Operate** mode for existing portal refinements.
7. **Protect ClassHub Identity & Portal Boundaries**: Never replace AWKUM ClassHub's `design.md` color system (`#F8F0E5`, `#FFF9F1`, `#493222`, `#38271C`, `#668064`, `#C84B31`), existing mobile UI layouts, or RBAC portal isolation (Master Admin, Teacher, CR, Student) with generic external themes.
8. **Strict No-Fake-Data Enforcement**: Never generate mock rosters, fabricated attendance numbers, or placeholder API successes to satisfy a visual template.
9. **Standard Quality Gates**: Always follow `firestore.rules` discipline and verify changes with `npm run lint` and `npm run build`.
10. **Strict Five-Repository Boundary**: Do not install unapproved external skill repositories or overwrite installed skills without an explicit user request.
11. **Keep `.agents/skills/` Clean**: Maintain one skill folder per skill with `SKILL.md` at its root, no duplicate copies, and verified relative links.
12. **Honest Tool Reporting**: Disclose explicitly whenever a skill helper script, hook, or browser check cannot execute in the active runtime environment (e.g., missing Chromium binary or non-hooked AI Studio runtime).

### Installed Project Skills Index (`.agents/skills/`)

| Category | Installed Skills | Primary Use in AWKUM ClassHub |
| :--- | :--- | :--- |
| **Firebase** | `firebase-basics`, `firebase-auth-basics`, `firebase-firestore`, `firestore-rules-creation`, `firebase-security-rules-auditor`, `firebase-hosting-basics` | Auth flows, Firestore queries/indexes, least-privilege `firestore.rules`, security audits, Hosting config |
| **Engineering** | `planning-and-task-breakdown`, `incremental-implementation`, `test-driven-development`, `debugging-and-error-recovery`, `security-and-hardening`, `code-review-and-quality` | Task scoping, TDD & bug-repro fixes, OWASP/RBAC hardening, structured code review (`../../references/*.md` in `.agents/references/`) |
| **UI Taste** | `design-taste-frontend` | Visual craft, anti-slop discipline, balanced layouts & micro-interactions |
| **UI Polish & Audit** | `impeccable` | Design QA (`audit`, `critique`, `polish`, `layout`, `typeset`, `adapt`, `harden`, `clarify`, `optimize` under `reference/`) |
| **Design Intelligence** | `ui-ux-pro-max`, `ui-styling`, `design-system` | Searchable UX/Tailwind/accessibility guidance (`scripts/search.py`), responsive styling, CSS token specs |

