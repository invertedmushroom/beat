# Repository Agent Instructions

## 1. Canonical Sources of Truth

Read the smallest authoritative source that resolves the uncertainty: code for implementation, contracts and invariants for behavior, the architecture map for structure, ADRs for past decisions.

- [`docs/architecture.md`](docs/architecture.md) — Implemented architecture: execution flows, module and seam map, state authority, verification commands. Read first.
- [`docs/invariants.md`](docs/invariants.md) — Invariants (`@MODULE -> !INVARIANT`), rejected simplifications, symptom-cause-fix matrix. Before editing a file, match its path against the Scope globs.
- [`docs/contracts/`](docs/contracts/README.md) — Seam guarantees: hosted room protocol, SpacetimeDB control plane.
- [`docs/guide/`](docs/README.md#guides) — Feature pages: networking, replays, PWA, controls, Workbench, Arena rules, adding a game.
- [`docs/adr/`](docs/adr/README.md) — Decision records for hard-to-reverse choices.
- [`docs/plan/`](docs/plan/README.md) — Scratchpad plans and [`deviations.md`](docs/plan/deviations.md). Plans do not define implemented behavior.

When a contract, invariant, or test can establish a fact, use it instead of chat history. When a change alters behavior, update the owning document in the same change. Fact ownership: [`docs/README.md`](docs/README.md#fact-ownership).

## 2. Tool Routing

- **`rtk`:** When `rtk` is installed, prefix shell commands with `rtk`. Use supported subcommands for routine output and `rtk proxy <command>` for unsupported commands or complete, machine-readable output.
- **`code-review-graph`:** Before cross-file changes or code reviews, request minimal graph context for this repository. Build or update the graph first when missing or stale. Use targeted caller/callee and impact queries. Confirm findings against source.
- **`ast-grep`:** Use `ast-grep run -p '<pattern>' src/ spacetimedb/src/ tests/` for AST-shaped questions: callers, constructors, import forms. Use `rg` for plain text, filenames, docs, and config. `sgconfig.yml` configures the boundary rules. Pair each rule in `tools/structural/rules/` with a case in `tools/structural/tests/`. When a rule fails to parse, repair or disable that rule and continue with `ast-grep run`.
- **Verification commands:** [`docs/architecture.md`](docs/architecture.md#5-verification-commands).

## 3. Orchestration Trigger Table

When a task or modified file matches a signal, load the mapped skill and owning reference before editing or finalizing.

| Phase | Observable Signal | Skill | Owning Reference |
| :--- | :--- | :--- | :--- |
| **Pre-Change** | Module interface, seam placement, or testability design | [`codebase-design`](.agents/skills/codebase-design/SKILL.md) | [Module & Seam Map](docs/architecture.md#3-module--seam-map) |
| **Pre-Change** | Ambiguous domain rule, ownership, state transition, or a possible ADR | [`domain-modeling`](.agents/skills/domain-modeling/SKILL.md) | [`docs/adr/`](docs/adr/README.md), [`docs/invariants.md`](docs/invariants.md) |
| **Pre-Change** | Hard-to-reverse decision that compilation and tests cannot verify | [`doubt-driven-development`](.agents/skills/doubt-driven-development/SKILL.md) | [`docs/invariants.md`](docs/invariants.md) |
| **Pre-Change** | Design question that a throwaway build answers faster than discussion | [`prototype`](.agents/skills/prototype/SKILL.md) | [`docs/plan/`](docs/plan/README.md) |
| **Pre-Change** | Runtime input validation, browser storage, resource lifetimes, suspend/resume, PWA | [`typescript-browser-apps`](.agents/skills/typescript-browser-apps/SKILL.md) | [PWA guide](docs/guide/pwa.md) |
| **Pre-Change** | SpacetimeDB tables, reducers, or visibility filters in `spacetimedb/` | [`typescript-server`](.agents/skills/typescript-server/SKILL.md), [`concepts`](.agents/skills/concepts/SKILL.md) | [Control plane contract](docs/contracts/stdb-control-plane.md) |
| **Pre-Change** | SpacetimeDB client SDK use in `src/rooms/spacetimeDirectory.ts` | [`typescript-client`](.agents/skills/typescript-client/SKILL.md) | [Control plane contract](docs/contracts/stdb-control-plane.md) |
| **In-Flight** | `spacetime` CLI: build, generate, publish, logs | [`cli`](.agents/skills/cli/SKILL.md) | `stdb:*` scripts in `package.json` |
| **In-Flight** | Bug report, failing or flaky test, regression, slowdown | [`diagnosing-bugs`](.agents/skills/diagnosing-bugs/SKILL.md) | [Symptom-cause-fix matrix](docs/invariants.md#operational-symptom-cause-fix-matrix) |
| **In-Flight** | Working code that is hard to read or extend | [`code-simplification`](.agents/skills/code-simplification/SKILL.md) | [`docs/invariants.md`](docs/invariants.md#load-bearing-rationale-rejected-simplifications) |
| **Post-Change** | PR, branch diff, pre-merge audit, or invariant index update | [`decision-pr-review`](.agents/skills/decision-pr-review/SKILL.md) | [`docs/invariants.md`](docs/invariants.md), [`docs/plan/deviations.md`](docs/plan/deviations.md) |
| **Output** | `AGENTS.md`, a skill, or an agent-facing doc | [`writing-for-agents`](.agents/skills/writing-for-agents/SKILL.md) | [Fact ownership](docs/README.md#fact-ownership) |

These skills have no repository-specific reference and trigger from their own descriptions: `grilling`, `mcp`, `concept-article`, `diagram-design`, `porting-spec`, `advanced-rust-integration`.

The user invokes these skills by name: `concept-clarity`, `grill-with-docs`, `handoff`, `improve-codebase-architecture`, `retro`, `wait-what`.

## 4. Core Guardrails

- **Fidelity over recall:** Accept a bug hypothesis only with an external executable signal. A bug fix requires a regression test that fails when the fix is reverted.
- **Verification before completion:** Claim that tests pass, a build succeeds, or a bug is fixed only after running the exact command fresh after the last edit and observing its exit status in the current turn.
- **Receiving code review:** Verify a review comment against code, invariants, and tests before applying it. When a suggestion is factually wrong or breaks an invariant, push back with evidence.
- **Target vs. implemented:** Distinguish intended design from verified behavior.
- **Subagent isolation:** Dispatch a subagent with a clean context: the brief, the artifact, and the contract. Keep the parent's reasoning history out.
- **Fact ownership:** One home per fact, per the table in [`docs/README.md`](docs/README.md#fact-ownership).

### Global Software Engineering Invariants (`!GLOBAL_INVARIANTS`)

- `!INVARIANT [Coupling_Cohesion_Law]`: Enforce **Data Coupling** (modules share only primitive/typed parameters) and **Functional Cohesion** (single unambiguous responsibility). **Content Coupling** (modifying another module's internal state), **Common Coupling** (shared mutable globals), and **Control Coupling** (boolean mode flags steering internal control flow) are strictly forbidden.
- `!INVARIANT [McCabe_Cyclomatic_Bound]`: Cyclomatic complexity $V(G) = E - N + 2P$ must remain $\le 10$ per function; $V(G)$ defines the strict lower bound of independent basis-path tests required.
- `!INVARIANT [Lehman_Entropy_Law]`: Every feature addition increases structural entropy unless paired with active complexity reduction.
- `!INVARIANT [Dijkstra_Verification_Law]`: Testing shows the presence of bugs, never their absence. Critical state invariants require formal boundary guards or property proofs alongside basis-path tests.

## 5. Cognitive Sketching & Entropy Visibility Rules

Eliminate verbose Chain-of-Thought filler. Route all intermediate reasoning through **Sketch-of-Thought (SoT)** and **Chain of Draft (CoD)** constraints ($\le 5\text{ words}$ per step):
1. **Conceptual Chaining (`#NodeA -> #NodeB => #Outcome`):** Use for call-graph tracing, impact radius, and module dependency mapping.
2. **Chunked Symbolism (`s_t --[guard]--> s_{t+1} | V(G) <= 10`):** Use for state transitions, concurrency bounds, memory layouts, and complexity verification.
3. **Expert Lexicons (`@FLOW`, `!INV`, `SensitivityPoint`, `TradeoffPoint`, `CarrierFusion`):** Use exact domain and architectural tokens without conversational definitions.
4. **Entropy Triage & Visibility Audit (`arXiv:2610.18861v1`):**
   - Collapse low-entropy mechanical steps ($H_s < \tau$: routine file reads, boilerplate imports) into silent/compact notation.
   - Force high-entropy steps ($H_s \ge \tau$: branch choices, invariant trade-offs, rejected alternatives) into explicit text mode.
   - **Pre-Output Visibility Audit:** Before emitting a final response or handoff, audit the visible output as an independent cold-start critic: can a human engineer reconstruct the underlying *Theory of the Program* (Naur's Theory Building) and verify every decision without reading hidden tool traces? If not, restore the missing decision step to text.
