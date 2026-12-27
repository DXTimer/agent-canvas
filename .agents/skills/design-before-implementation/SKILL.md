---
name: design-before-implementation
description: Shape understandable app experiences around user goals before implementation. Use for substantive product behavior, including changes to grouping, identity, defaults, action scope, status, and recovery in existing layouts or backend code. Routine copy fixes, cosmetic repairs, and behavior-preserving internal refactors can proceed directly.
---

# Design before implementation

Design an experience that helps the person accomplish something with less effort
and uncertainty. Their goal and understanding should shape the product's objects,
behavior, and implementation. A complete brief, attractive screen, or passing
interaction check does not establish that the product decision is good.

## Decide whether design is needed

Classify by the effect on the person, not the files edited or lines changed.
Changes to grouping, identity, ownership, choice, navigation, action scope,
defaults, permissions, status interpretation, waiting, and recovery are experience
changes even inside an established layout. Treat a meaningful change in those
areas as substantive. Do not use "the existing UI supports it" as an exemption.

For substantive work, deliver the design handoff before the first production edit.
A user-reviewed design in the current task can satisfy it; do not repeat settled
discovery. Honor explicit user instructions to skip this phase. Routine changes
that preserve the experience need only a proportionate direct check.

## Understand the job before choosing the mechanism

Separate the reported symptom, the user's suggested mechanism, and the outcome
they need. Ground the outcome in the product's purpose and audience. Describe a
concrete situation: what brings the person here, what they already know, and what
they should be able to accomplish afterward. A changed count, fewer controls, or
a completed configuration is supporting evidence, not necessarily their outcome.

Inspect the current journey with realistic content before choosing a direction.
Use the rendered app when available and source to explain behavior. Distinguish
observations from hypotheses; source inspection cannot establish visual quality.
Read-only investigation and isolated technical probes are appropriate here.

Question existing boundaries when they cause the pain, without turning a focused
request into a whole-product redesign. Reuse settled behavior when it remains
coherent. Ask only about consequential uncertainty that evidence cannot resolve;
bring a recommendation instead of making the user supply the design.

## Make the product do the work

Choose the concepts people need for their task, rather than exposing every entity
the implementation stores. Establish what an item represents, why it lives here,
what its primary action changes, and what remains true when the person returns.
Labels, placement, action scope, and resulting states must tell the same story.

Trace the work the person must understand, choose, supply, remember, and repair.
Let the app infer, prepare, reuse context, and resolve interchangeable options
when it has sufficient evidence. A wizard, collapsed section, or smaller list
can leave exactly the same difficult decisions with the user. Explain the work
actually removed and any judgment that rightly remains theirs.

For every consequential choice, provide the information needed to choose and a
way to inspect relevant differences or consequences. Identifiers, unexplained
categories, and counts rarely explain meaning. If necessary information is
unavailable, expose that limit and design how it will be obtained; do not invent
meaning or present an uninformed choice as ready to use. Progressive disclosure
may defer detail, but must not hide information needed for the current decision.

Consider a credible alternative that could make the person's task easier,
including removing a requirement or using an existing flow. Compare alternatives
on the same complete task, including exceptions and retained user work. Do not
reject an alternative for a cost the recommendation also imposes. Favor the
smallest coherent solution; fewer visible elements alone do not prove simplicity.

Give visual priority to the person's purpose, relevant state, and next action.
Use language written for that audience. Technical metadata and advanced controls
belong where they help a real decision. Status must describe what is actually
known, without implying readiness, safety, or success from unrelated evidence.
Use the project's design system for hierarchy, density, alignment, accessibility,
keyboard focus, motion, and constrained windows after choosing the interaction.

Carry the journey through action, result, return, and a consequential interruption
or change. Show what persists, what becomes available, and how recovery preserves
progress. A retry message must provide an actionable route; avoid handing the
person an internal diagnosis that the product could resolve itself.

## Challenge the proposed experience

Before handoff, walk a realistic task through the rendered proposal as a person
without implementation knowledge. Start with their intent, not the control you
want to demonstrate. Include a case that puts the recommendation under pressure,
using representative content rather than only the easiest or cleanest example.

Check whether they can recognize the right item, make an informed decision,
predict the action's effect, recognize completion, and continue after a relevant
failure or change. Follow apparent affordances: a claim that something can be
reviewed, connected, or recovered needs a designed route and useful information.
The prototype can simulate execution, but must show the intended result and
consequences; a button appearing or responding is not task completion.

Revise when the walkthrough reveals a missing decision, unexplained distinction,
avoidable configuration, or competing visual emphasis. A prose justification
does not repair an interface that cannot communicate it. If a material gap
remains, identify it as unresolved instead of declaring the design ready.

Use these questions to improve the proposal, not to generate a ceremonial
checklist. Keep only findings, tradeoffs, and open decisions that matter. Do not
claim an agent walkthrough predicts unaided human behavior.

## Required design handoff

Before production edits, deliver a compact, user-visible proposal containing:

- **Brief:** the person's task and outcome, current friction and evidence, scope,
  assumptions, and observable success in accomplishing that task.
- **Visual:** show the proposed experience with realistic content. For spatial UI
  questions, use a rendered wireframe, annotated screenshot, or interactive
  prototype. For a relationship or state-model question, a small diagram can be
  sufficient. Show the action's outcome and relevant failure or change state.
  A tool-only screenshot is not a user-visible proposal; display it in the reply.
- **Recommendation:** explain why this direction serves the task better than the
  credible alternative, its material tradeoff, and the user work removed or left.
  Include any weakness found in the walkthrough that still needs resolution.
- **Focused uncertainty:** ask only the consequential question that cannot be
  resolved from the evidence. Do not make the user design the feature through a
  questionnaire, or silently settle an unresolved choice in code.

**Deliver the first design proposal in a turn before production implementation.**
End that design turn with the proposal available for the user to assess. Explain
that this design handoff is required by this skill and link to this SKILL.md;
ask about the actual unresolved decision, rather than a generic "may I code?".
Once needed feedback is available, implement the agreed direction without asking
again for routine permission. Continue independent investigation while awaiting
an answer, but do not implement behavior that depends on that answer.

Do not edit production code or behavior-setting tests during the design phase.
The first implementation patch must follow the design handoff. Prose announcing
an approach, a promise to show a mockup later, and post-implementation screenshots
do not satisfy it. If a rendered view is unavailable, provide an honest lower-cost
visual and state the limitation rather than skipping design.

## Verify the task after implementation

Let experience findings change the data model or API when necessary. Walk the
implemented task and relevant recovery, and run focused behavior checks. Evaluate
whether the person can reach the intended outcome with the promised reduction in
effort; counts, screen fit, and control responsiveness cover only parts of that.
Report functional tests, rendered inspection, observed human usability, and real
provider/harness verification separately. A prototype establishes only what it
simulates. Apply the project's real-provider requirements whenever applicable.

Keep a short task record of the decision, tradeoff, acceptance conditions, design
handoff, and verification limits. Do not put a past task's proposed solution into
this reusable method. If production edits started too early, stop further
implementation and disclose the order violation; preserve work and produce the
missing design handoff. Do not relabel later tests or screenshots as earlier design.
