@RTK.md

## Product And Experience Acceptance

For app work that changes the experience, read and use
[design-before-implementation](.agents/skills/design-before-implementation/SKILL.md).
This is required even when the skill was not automatically selected.

The design phase applies to changes in grouping,
identity, ownership, navigation, defaults, action scope, permissions, status,
waiting, and recovery. Backend implementation, an existing layout, a small diff,
or an apparently obvious solution does not exempt a change in what the user sees,
understands, or can do.

Before the first production edit for a new substantive experience:

1. Inspect the current journey and publish a concise brief: the person's task
   and outcome, evidence, assumptions, scope, and observable task success.
2. Show a concrete visual proposal and its action outcomes. Challenge it through
   a realistic task and consequential exception; revise gaps in understanding,
   informed choice, or avoidable user work. Recommend a direction against a
   credible alternative and explain its material tradeoff.
3. Deliver that design handoff before starting implementation. The first proposal
   and production implementation belong in separate turns. Resolve consequential
   open questions with the user; do not silently turn assumptions into behavior.

Read-only investigation and isolated feasibility probes are allowed during design.
Do not edit production code or behavior-setting tests while calling that work
exploration. A plan to show a visual later, a prose recommendation alone, or
screenshots taken after implementation do not satisfy the design handoff.

If the user has already reviewed the relevant design, implement within that scope.
Honor an explicit user request to skip the handoff. Routine wording corrections,
cosmetic repairs with unchanged behavior, and internal refactors with no experience
change can proceed directly; reusing components is not itself such an exception.

Verify the rendered task, relevant failure, and recovery after implementation.
Report functional, visual, observed-usability, and provider evidence separately.
Passing tests or completing design steps do not establish usable design. Evaluate
the product decisions and whether the person can accomplish the intended task.

## Provider And Harness Acceptance

Mock adapters, mock agents, fixtures, and test doubles may be used for unit and
contract testing, but they are never proof that provider- or harness-backed
behavior is implemented, working, or complete.

Do not describe such a feature as done or verified unless the relevant path has
worked with an actual third-party provider or agentic harness. Tests should
exercise the real adapter boundary, and acceptance evidence must identify the
real provider or harness used. If only mock coverage exists, state that the
feature remains unverified in real operation.

<!-- ASTRYX:START -->

Astryx v0.3.0 · 155 components
CLI: run every command as `bunx astryx <cmd>` (shown below as `astryx ...`).

SETUP (once, in your app entry e.g. main.tsx) — without these, components render unstyled:
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";

WORKFLOW — discover, don't guess. Before writing UI:

1. `astryx build "<idea>"` — START HERE: returns a kit (closest [page] + [block]s + [component]s). No args = full playbook.
2. `astryx template <name> [--skeleton]` — scaffold the [page]/[block]s it named, or study their layout. Templates are reference code.
3. `astryx component <Name>` — props + examples for every component you use.

RULES:

- No <div> — components do all layout/spacing. Full page → AppShell; sidebar nav → SideNav.
- Frame first: pick the shell (AppShell / Layout+LayoutPanel) and budget regions in px BEFORE writing content (`astryx docs layout`).
- Dense data = rows (Table, List/Item) edge-to-edge — never Card-wrapped list items. Card = dashboard widgets, galleries, settings groups only.
- Status → StatusDot/Token; Badge only for counts and enumerated states, never decoration.
- Custom styling: component props first; else style/className with tokens — var(--color-_|--spacing-_|--radius-\*). No raw hex/px. (No StyleX/Tailwind compiler here — don't use xstyle/utility classes.)
- Tokens for every value (`astryx docs tokens`). Brand/accent via `astryx theme` — never override --color-\* in :root.
- SELF-CHECK before you finish: re-read the file and replace any raw <div>/<span> layout, imported .css/@apply, or hardcoded value (#hex, 16px) with the component or a token (var(--color-_|--spacing-_|…)). If unsure a component/prop exists, run `astryx component <Name>` / `astryx search "<thing>"`; don't hand-roll CSS.

MORE CLI:
search "<query>" find any component / hook / doc / template / block
component --list 155 components by category
template --list page + block recipes
docs <topic> color, elevation, icons, illustrations, internationalization, layout, migration, motion, principles, shape, spacing, styling, theme, tokens, typography
swizzle <Name> eject component source for deep customization
upgrade --apply run after any @astryxdesign/core bump

<!-- ASTRYX:END -->
