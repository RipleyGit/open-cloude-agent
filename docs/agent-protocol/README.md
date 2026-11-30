# Agent-Guided Development Protocol

A reusable protocol for governing how AI coding agents interact with a codebase. Technology-agnostic — works with any language, framework, or build system.

## Who this is for

Teams that use AI coding agents (Claude Code, Cursor, Copilot Workspace, Codex, etc.) and want:

- Consistent code placement decisions across human and AI contributors
- Architecture boundaries that are **enforced**, not just documented
- Agent instructions that stay current without manual sync

## Quick start

```
your-project/
├── AGENTS.md                          # Router — 分发到对应 skill
├── .agents/skills/
│   ├── <zone-a>-standards/SKILL.md    # Zone A 的原则文档
│   └── <zone-b>-standards/SKILL.md    # Zone B 的原则文档
├── docs/architecture/
│   └── README.md + 编号的子系统文档
├── CONTRIBUTING.md                    # 人类贡献者指南
└── <lint-config>                      # 边界规则的机器执行者
```

Copy the templates below, fill in the blanks, delete what doesn't apply.

---

## Core design principles

### 1. Rules live in exactly one place

Every rule has exactly one canonical source. Other documents **link to** it, never **copy** it.

| Rule type | Canonical location | Why there |
|---|---|---|
| Code placement | `.agents/skills/*/SKILL.md` | Agent reads it on every task |
| Architecture invariants | `docs/architecture/*.md` | Too long for a skill file |
| Commit format | `commitlint.config.*` | Machine-enforced |
| Boundary rules | Lint config | Machine-enforced |

If a rule appears in two places, one will rot. Pick the authoritative one and delete the other.

### 2. Documents are instructions, not descriptions

A skill file is a **command list**, not a knowledge base:

```markdown
# Bad — describes
The project uses a modular architecture where each feature has its own directory...

# Good — instructs
Place each feature in `<root>/modules/<feature-name>/`.
Export only through `index.ts` at the module root.
Never import another module's internal files.
```

### 3. Two tiers of enforcement

| Tier | Severity | What goes here | Why |
|---|---|---|---|
| **Architecture** | `error` (blocks commit) | Module boundaries, import restrictions, naming conventions | Violations compound — one deep import invites fifty |
| **Quality** | `warn` (visible, doesn't block) | Code style, complexity, best practices | Backlog can be burned down incrementally |

Promoting a `warn` to `error` before fixing existing violations makes the entire lint suite useless — nobody runs a tool that always fails.

### 4. The agent should never need to guess "where does this go?"

The single most common agent mistake is putting code in the wrong place. The protocol solves this with **one mechanical rule**: the number of consumers determines the location.

---

## Protocol specification

### Layer 1: AGENTS.md — The Router

The root `AGENTS.md` does **only one thing**: routes the agent to the right skill based on what files are being touched. It contains zero rules of its own.

**Template:**

```markdown
# Repository guidance

## <Zone A name>

For every task that creates, modifies, refactors, or reviews code under
`<zone-a-path>/`, load and follow `$<zone-a>-standards` from
`.agents/skills/<zone-a>-standards/SKILL.md`.
Apply it only to <Zone A> code; do not impose those rules on <Zone B>.

## <Zone B name>

For every task that creates, modifies, refactors, or reviews code under
`<zone-b-path>/`, load and follow `$<zone-b>-standards` from
`.agents/skills/<zone-b>-standards/SKILL.md`.
Apply it only to <Zone B> code; do not impose those rules on <Zone A>.
```

**Design constraints:**

- **Keep it under 30 lines.** If it's longer, you're putting rules here instead of in skills.
- **Always include the "do not impose" clause.** Zones exist because their rules differ. Without this clause, an agent touching both zones will average the two rule sets, which is wrong.
- **One zone per directory tree.** If two zones share a directory, the boundary is unenforceable.

**Typical zone splits:**

| Project type | Zone A | Zone B | Zone C |
|---|---|---|---|
| Full-stack web | `frontend/` or `src/` | `server/` or `api/` | — |
| Monorepo | `packages/core/` | `packages/web/` | `packages/mobile/` |
| ML pipeline | `training/` | `serving/` | `data/` |
| Mobile app | `ios/` | `android/` | `shared/` |

### Layer 2: Skill files — The Rules

Each skill file is a complete, self-contained set of rules for one zone. It answers three questions:

1. **Where does new code go?** (placement rules)
2. **How do modules talk to each other?** (boundary rules)
3. **What patterns are banned?** (prohibition list)

**Template structure:**

```markdown
# <Zone> Module Standards

## Directory layout

<Root>/<modules-dir>/<feature-name>/
├── index.ts          # Barrel — the ONLY public API
├── <feature>.xyz     # Primary implementation
├── <sub-files>       # Internal files, never imported from outside
└── tests/            # Co-located tests

## Placement rules

A definition's location is determined by **how many modules consume it**:

| Consumers | Location | Rationale |
|---|---|---|
| 1 (same module) | Keep it in the consuming file | No abstraction needed |
| 1 (same module, file too large) | Move to a sibling file in the same module | Still private |
| ≥2 modules | `<shared-dir>/<category>.ext` | Shared code has one canonical home |

### Shared categories

| Category | File | What goes here |
|---|---|---|
| Types/interfaces | `<shared>/types.ext` | Data shapes used across modules |
| Utilities | `<shared>/utils.ext` | Pure functions used across modules |
| Constants | `<shared>/constants.ext` | Config values used across modules |

## Boundary rules

1. Cross-module imports MUST go through the target module's barrel (`index`) file.
2. Imports from `<shared>/types` MUST be type-only imports (no runtime values).
3. All imports MUST use the configured path alias (e.g., `@/`, `~/`, `#/`).
   Relative imports (`./`, `../`) are forbidden outside a module's own files.

## Prohibitions

Do NOT create:
- Module-local `types.ext` files (use `<shared>/types.ext`)
- Module-local `utils.ext` files (use descriptive names or `<shared>/utils.ext`)
- Module-local `constants.ext` files (use `<shared>/constants.ext`)
- Barrel files that re-export everything (`export * from`)

## <Zone-specific rules>

(Add rules here that are specific to this zone's technology or patterns.)
```

**Key design decisions:**

- **"Usage count determines placement" is the entire placement strategy.** It's mechanical, unambiguous, and needs no domain knowledge. An agent can follow it without understanding the business logic.
- **The prohibition list is as important as the rule list.** Agents have strong priors from training data. If your codebase doesn't use a common pattern (e.g., module-local type files), you must explicitly ban it, or the agent will re-introduce it.
- **No code examples in the skill file.** Examples go stale. Rules written as imperative sentences don't. If you need examples, link to a real file in the repo.

### Layer 3: Lint configuration — The Enforcer

The skill file says the rules; the lint config **enforces** them. Without this layer, every rule is a suggestion.

**What to enforce (technology-agnostic checklist):**

| Rule | Enforcement mechanism | Example tools |
|---|---|---|
| Cross-module imports go through barrel | Boundary/dependency rule | `eslint-plugin-boundaries`, `dependency-cruiser`, `oxlint boundaries`, Kotlin `internal` modifier |
| No relative imports across modules | Import restriction rule | `no-restricted-imports`, `@typescript-eslint/no-restricted-imports` |
| Type imports are type-only | Import style rule | `@typescript-eslint/consistent-type-imports`, Rust `use` conventions |
| No banned file names | Custom rule or script | `ls-lint`, custom lint rule |

**The two-tier severity model:**

```
# In your lint config (pseudocode):

# Tier 1: Architecture — MUST be error
boundary-violations:    error
restricted-imports:     error
naming-conventions:     error

# Tier 2: Quality — SHOULD be warn until backlog is zero
code-complexity:        warn
unused-variables:       warn
style-preferences:      warn
```

**Pre-commit hook template:**

```bash
#!/bin/sh
# .husky/pre-commit (or equivalent)

# Run lint ONLY on staged files — full-repo lint is for CI
npx lint-staged   # or pre-commit, lefthook, etc.
```

```json
// lint-staged config
{
  "<zone-a-path>/**/*.{ext}": ["<linter> --fix"],
  "<zone-b-path>/**/*.{ext}": ["<linter> --fix"]
}
```

### Layer 4: Architecture docs — The "Why"

Skill files say **what**. Architecture docs say **why**. They are for humans (and agents that need deep context), not for routine enforcement.

**Template for each subsystem doc:**

```markdown
# <Subsystem Name>

## In one paragraph

<What this subsystem does, in plain language. If you can't say it in one
paragraph, you're documenting two subsystems.>

## Mental model

<Numbered list of invariants — things that are ALWAYS true about this
subsystem. These are the rules that, if violated, cause subtle bugs.>

1. ...
2. ...

## The pieces

<List every file/module involved, with a one-line role description.
Reference by symbol name, not line number — line numbers rot.>

| File | Role |
|---|---|
| `path/to/file.ext` | Does X |

## <Main technical content>

<The bulk of the document. Explain the interactions between pieces —
this is what can't be read from any single file.>

## Common gotchas

<Things that have burned people before. Each entry should name the
symptom, the cause, and the fix.>

- **Symptom**: ...
  **Cause**: ...
  **Fix**: ...

## If you change this, check that

<Coupling table — when you touch file A, what else might break?>

| If you change... | Also check... | Because... |
|---|---|---|
| ... | ... | ... |
```

**Index file (`docs/architecture/README.md`) template:**

```markdown
# Architecture documentation

## Reading paths

| Situation | Start here |
|---|---|
| New to the project | Doc 01, then 02 |
| Debugging <symptom A> | Doc 03 |
| Debugging <symptom B> | Doc 05 |

## Cross-cutting invariants

<Rules that span multiple subsystems>

1. ...

## Symptom lookup

| Symptom | Likely subsystem |
|---|---|
| ... | Doc XX, section Y |
```

### Layer 5: Commit conventions — The Release Pipeline

```bash
# .husky/commit-msg
npx commitlint --edit "$1"
```

```js
// commitlint.config.js
module.exports = { extends: ['@commitlint/config-conventional'] };
```

This enables automated changelogs and release notes from commit history. The standard types (`feat`, `fix`, `perf`, `refactor`, `docs`, `chore`, `ci`, `test`, `build`, `style`) are sufficient for most projects.

---

## Adaptation checklist

When applying this protocol to a new project:

### Step 1: Define zones (30 minutes)

- [ ] Identify 2–4 top-level directory trees with **different rules**
- [ ] Verify no zone shares a directory with another
- [ ] Write `AGENTS.md` (should be < 30 lines)

### Step 2: Write skill files (2–4 hours per zone)

- [ ] Define the directory layout convention
- [ ] Write the placement rules using the "consumer count" table
- [ ] List the shared-code categories and their canonical files
- [ ] Write the boundary rules (barrel-only, type-only, alias-only)
- [ ] Write the prohibition list (what the agent must NOT create)
- [ ] Add zone-specific rules (framework conventions, naming, etc.)

### Step 3: Configure enforcement (2–4 hours)

- [ ] Install a boundary-aware linter for your language
- [ ] Encode boundary rules as `error`
- [ ] Encode quality rules as `warn`
- [ ] Set up pre-commit hooks (lint-staged + commitlint)
- [ ] Run lint on the full repo — fix all `error`s, leave `warn`s
- [ ] Verify: create a file that violates a boundary → lint fails

### Step 4: Write architecture docs (optional, 1–2 days)

- [ ] Identify subsystems where behavior lives in interactions, not files
- [ ] Write one doc per subsystem using the template
- [ ] Create the index with reading paths and symptom lookup
- [ ] Link from architecture docs to each other, **not** from AGENTS.md

### Step 5: Validate (1 hour)

- [ ] Ask an agent to add a feature — does it put code in the right place?
- [ ] Ask an agent to refactor — does it respect boundaries?
- [ ] Deliberately violate a boundary — does lint catch it?
- [ ] Submit a bad commit message — does commitlint reject it?

---

## Anti-patterns

| Anti-pattern | Why it fails | What to do instead |
|---|---|---|
| Putting rules in AGENTS.md | File grows, rules contradict, agent context overflows | AGENTS.md routes; skills hold rules |
| Rules without lint enforcement | Agent follows them 80% of the time, humans 60% | Every architecture rule needs a matching lint rule |
| All lint rules at `error` from day one | Lint always fails → nobody runs it → rules are dead | Start quality rules at `warn`, promote one at a time |
| Code examples in skill files | Examples rot faster than rules | Link to a real file, or write imperative sentences |
| One giant skill file for the whole repo | Zones have different rules; averaging them is wrong | One skill per zone, with the "do not impose" clause |
| Architecture docs referenced by AGENTS.md | Agent loads 4000 lines of context on every task | Skills are for routine work; arch docs are for deep dives |
| `CONTRIBUTING.md` duplicating directory structure | Goes stale after any refactor | Link to the skill file, or generate from the filesystem |

---

## Relationship to other standards

This protocol is **complementary** to, not a replacement for:

- **ADRs (Architecture Decision Records)**: ADRs record *why* a decision was made. This protocol records *what the current rules are*. An ADR explains why you chose module boundaries; the skill file states where the boundaries are.
- **RFC processes**: RFCs propose changes. This protocol documents the result after a change is accepted.
- **Style guides**: Style guides cover formatting and naming. This protocol covers placement and boundaries. They occupy different layers.

---

## Version

Protocol v1.0 — extracted from [open-cloude-agent](https://github.com/anthropics/claude-code) internal practices, 2026-11.
