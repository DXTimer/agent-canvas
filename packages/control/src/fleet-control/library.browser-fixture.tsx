import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { VStack } from "@astryxdesign/core/Stack";
import { controlRouteUrl } from "../browser-origin";
import { libMachines, seedMcps, seedSkills } from "../data/library";
import { createInitialFleetState } from "./initial-state";
import * as library from "./library-controller-methods";
import { renderLibraryBundlePage } from "./LibraryBundlePage";
import { renderLibraryBundlesPanel } from "./LibraryBundlesPanel";
import { renderLibraryMcpDetailView } from "./LibraryMcpDetailView";
import { renderLibraryMcpPanel } from "./LibraryMcpPanel";
import { renderLibrarySkillDetailView } from "./LibrarySkillDetailView";
import { renderLibrarySkillsBoardPanel } from "./LibrarySkillsBoard";
import { renderLibrarySourceIcon } from "./LibrarySourceIcon";
import { renderLibraryView } from "./LibraryView";
import type { State } from "./types";
import { initialWorkspaceRoute, routeForState } from "./workspace-state";

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * The Library with its real controller methods, render model, route
 * serialization and views. Only FleetControl's state plumbing is stood in for:
 * state is restored from the URL the way the constructor does, and every
 * change is written back the way componentDidUpdate does.
 */
function createHarness(rerender: () => void) {
  const route = initialWorkspaceRoute(window.location.href);
  const harness: any = {
    state: {
      ...createInitialFleetState("library"),
      ...(route.libraryTab ? { libTab: route.libraryTab } : {}),
      ...(route.libraryItem ? { libSel: route.libraryItem, libDetail: route.libraryItem } : {}),
    } as State,
    skills: seedSkills(),
    managedSkills: [],
    mcps: seedMcps(),
    presets: [
      {
        id: "bundle-review",
        ownerHostId: "mac-mini-01",
        name: "Review kit",
        color: "#3fb950",
        desc: "Everything a review session needs.",
        items: [{ kind: "mcp", assetId: "github-mcp" }],
        createdAt: "2026-09-30T00:00:00Z",
        updatedAt: "2026-09-30T00:00:00Z",
      },
    ],
    setups: [],
    plugins: [],
    libMachines,
    libNodes: libMachines.map((machine) => machine.id),
    store: {
      snapshot: {
        providerInstances: [],
        hosts: libMachines.map((machine, index) => ({
          id: machine.id,
          name: index === 0 ? "Studio Mac" : `Host ${index + 1}`,
        })),
      },
    },
    currentProjects: () => [],
    bump: () => rerender(),
    applyLibrarySnapshot: () => undefined,
    setState(update: any) {
      const patch = typeof update === "function" ? update(harness.state) : update;
      harness.state = { ...harness.state, ...patch };
      const next = controlRouteUrl(window.location.href, routeForState(harness.state));
      if (next !== window.location.href) window.history.replaceState(null, "", next);
      rerender();
    },
  };
  // Bind every Library controller method the render model calls on `this`.
  return new Proxy(harness, {
    get(target, key: string) {
      if (key in target) return target[key];
      const method = (library as any)[key];
      if (typeof method === "function") return (...args: unknown[]) => method(target, ...args);
      return () => undefined;
    },
  });
}

function App() {
  const [, setTick] = useState(0);
  const [harness] = useState(() => createHarness(() => setTick((tick) => tick + 1)));
  useEffect(() => {
    (window as any).libraryHarness = harness;
  }, [harness]);
  const state: State = harness.state;
  if (state.view === "sessions")
    return (
      <VStack padding={4} data-composer-handoff="">
        Composer opened with {state.cLibraryOverlay?.items.map((item) => item.assetId).join(", ")}
      </VStack>
    );
  const lib = library.buildLib(harness, state);
  return (
    <VStack height="100dvh" gap={0}>
      {renderLibraryView(
        { lib },
        {
          renderSkillsBoard: (model) =>
            renderLibrarySkillsBoardPanel({
              lib: model,
              renderSourceIcon: renderLibrarySourceIcon,
            }),
          renderSkillDetail: renderLibrarySkillDetailView,
          renderMcpBoard: (model) =>
            renderLibraryMcpPanel({ lib: model, renderSourceIcon: renderLibrarySourceIcon }),
          renderMcpDetail: renderLibraryMcpDetailView,
          renderBundles: renderLibraryBundlesPanel,
          renderBundleDetail: renderLibraryBundlePage,
        },
      )}
    </VStack>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
