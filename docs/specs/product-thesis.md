# Product Thesis

## Summary

Agent Canvas helps one human run more AI-assisted work in parallel across a
fleet of machines.

The first user is a founder/developer working across product, engineering,
marketing, sales, strategy, research, and operations. They use Codex and Claude
Code subscriptions, run work on more than one machine, and need a better way to
organize distributed background sessions without constantly switching terminals,
hosts, repos, and mental contexts.

## The Problem

The user has more work than one local machine and one linear chat/terminal flow
can comfortably handle.

Pain points:

- MacBook Pro resources are limited when many things run in parallel.
- Additional machines such as a Mac mini provide compute, but add context
  switching cost.
- AI coding sessions are powerful, but easy to lose track of.
- Work may happen across repos, worktrees, scratch directories, and arbitrary
  project folders.
- Existing CLI tools expose useful power through subscriptions, but do not
  provide a unified operating surface.
- The user works across many domains, not only code.

## The Product Bet

The winning surface is not a richer terminal stream. The winning surface is a
durable work graph that coordinates AI work across machines.

The canvas should answer:

- What work exists?
- What is running?
- Which host is running it?
- Which filesystem context is it using?
- What needs my attention?
- What finished?
- What was produced?
- What should happen next?

## First Wedge

The urgent wedge is multi-host background agent orchestration.

Minimum compelling version:

1. MacBook Pro runs the control app.
2. MacBook Pro and Mac mini each run a lightweight daemon.
3. The control app can discover hosts and filesystem contexts.
4. The user can start Claude Code and then Codex sessions on either host.
5. A session can run in a repo, a new worktree, main, a scratch directory, or a
   controlled workspace.
6. Every session automatically appears as a canvas node.
7. The operational session view groups sessions by host and repo/context.
8. The canvas and operational view show status, attention, outputs, and
   follow-ups.
9. The user can continue, stop, review, branch, connect, or archive work.

## First Screen

The product should start with a canvas picker that makes it easy to return to
the last active canvas. The last active canvas should be one action away from
launch, while the picker still allows creating or opening other canvases.

## Product Surfaces

The product has two primary surfaces:

- **Canvas**: spatial work graph for ideation, context composition, visual
  monitoring, artifacts, and relationships.
- **Operational session view**: compact keyboard-driven view for quickly
  navigating active sessions, grouped by host and repo/context.

These surfaces are complementary. The operational view helps get work done
quickly; the canvas preserves context and relationships.

## Long-Term Shape

The canvas can become many things:

- infinite ideation whiteboard
- operational dashboard
- distributed agent command center
- project/work graph
- report and data visualization surface
- research workspace
- image generation surface
- AI-backed planning and execution environment

These are not mutually exclusive. The product should allow multiple canvases and
multiple canvas styles because different kinds of work need different surfaces.
