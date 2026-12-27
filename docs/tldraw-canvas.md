# tldraw canvas architecture

The tldraw editor is the browser-side interaction authority for the Agent Canvas. Selection,
camera state, shape geometry, frame parentage, arrow bindings, clipboard behavior, and history
must use tldraw APIs rather than parallel canvas controllers.

The daemon remains the semantic authority. `GET /api/canvases/:id/document` returns canonical
objects, relations, presentations, and per-canvas edge presentations. Mutations are sent to
`POST /api/canvases/:id/mutations` with an expected revision and an idempotency key.

An edge presentation is intentionally separate from its semantic relation. Arrow anchors, bends,
routing, and styling therefore belong to one visual presentation and cannot unexpectedly alter
another canvas.

The `?view=canvas` route opens tldraw. Historical `canvas=custom` and `canvas=tldraw` query
parameters are removed during route normalization; there is no alternate renderer or second
persistence authority.

## Native primitive policy

- Notes use tldraw `note` shapes, including rich-text editing.
- Containers use tldraw `frame` shapes and native parent/child behavior.
- Connections use tldraw `arrow` shapes and arrow bindings.
- Selection, resize, rotation, stacking, duplicate, delete, clipboard, camera, minimap, and
  undo/redo stay in the tldraw editor.
- The custom `agent-canvas-card` shape is limited to domain content that has no native tldraw
  equivalent: session state, harness output, reports, source provenance, tasks, and image prompts.
  It uses tldraw geometry, binding, accessibility, migration, and resize contracts.

The projection adapter may enrich a card from the control-plane view model, but it must take shape
identity, geometry, hierarchy, and edge state from `CanvasDocument`.

## Persistence and migration

Every write is an atomic `CanvasDocumentMutation[]` batch with an expected document revision and an
idempotency key. A stale write reloads the authoritative document instead of overwriting it.

Database startup performs two one-time migrations:

1. Legacy canvas rows become objects, relations, and presentations.
2. Existing semantic relations receive explicit edge-presentation records.

The migration marker prevents a deliberately deleted edge from being recreated on restart.
Portable backups include presentations, edge presentations, native shape metadata, hierarchy,
rotation, and stacking. Mutation replay logs and local migration markers are intentionally not
portable.

Projection validates stored stacking keys with tldraw's fractional-index implementation. Invalid
historical keys are omitted so tldraw assigns a valid native index instead of crashing during
document load.

## Internal-development license boundary

Agent Canvas is currently operated as an internal development tool: it is locally hosted by the
organization for development and testing and is not accessible to end users, customers, or the
public. Under that declared scope, no tldraw production key is configured.

Agent Canvas does not hide a watermark, patch license checks, or otherwise interfere with the
tldraw SDK's license enforcement. `VITE_TLDRAW_LICENSE_KEY` remains an optional build variable so a
valid key can be supplied before the deployment boundary changes.

Before making Agent Canvas accessible to end users, customers, or the public—or otherwise operating
it as a production deployment—re-review the current tldraw terms and configure a valid SDK key. The
key is a public client-side SDK key, not a daemon secret:

```sh
VITE_TLDRAW_LICENSE_KEY=your-license-key bun run build:control
```

The tldraw dependency is owned and exactly pinned by `@agent-canvas/control`. Upgrades or deployment
scope changes must include:

1. Review of the tldraw changelog and license terms.
2. Confirmation that the deployment still satisfies the internal-development boundary, or
   installation of the appropriate license key.
3. Typecheck and production build.
4. Custom card shape migration tests.
5. Browser coverage for selection, resize, frame parentage, arrow binding, undo/redo, and reload.
6. Migration and restore verification against a representative Agent Canvas database.

## Retirement gates

The legacy renderer was removed only after all retirement gates were recorded:

- [x] Canonical revisioned document API and atomic idempotent mutations.
- [x] Explicit edge presentations with one-time legacy backfill.
- [x] Native notes, frames, arrows, bindings, camera, selection, resize, delete, and history.
- [x] Domain-rich cards projected through one versioned custom tldraw shape.
- [x] Source placement and external drop coordinates use the tldraw viewport.
- [x] Portable backup/restore includes all tldraw presentation state.
- [x] `?view=canvas` is tldraw-only and historical surface parameters normalize away.
- [x] Typecheck, lint, production build, and the complete automated suite pass.
- [x] A real browser run covers canonical load, native frame/card/note/arrow rendering, native note
      creation, Delete, undo, redo, daemon persistence, and refresh.
- [x] Real Codex app-server and ACP harness smoke tests pass at their actual adapter boundaries.
- [x] A real Codex app-server canvas-agent workflow accepts a provider-created object into the
      canonical document and retains its explicit edge presentations.
- [x] A real browser pointer gesture creates a native bound arrow with both tldraw binding records,
      persists it through the canonical mutation boundary, and reconstructs it on a clean reload
      without console errors.
- [x] A portable backup from a representative pre-migration database restores into a clean
      destination, survives restart without duplicate edge backfill, and remains readable through
      the read-only graph projection used by the control snapshot.
- [x] The current deployment is explicitly scoped to internal development, the application does not
      interfere with tldraw license enforcement, and the production-deployment key requirement is
      documented as a mandatory future gate if that scope changes.
- [x] The custom route, renderer components, pointer/geometry controllers, compatibility graph-write
      endpoints, and renderer-only tests are removed.

The legacy database migration and portable restore path remain supported. They are data
compatibility mechanisms, not a runtime renderer rollback.
