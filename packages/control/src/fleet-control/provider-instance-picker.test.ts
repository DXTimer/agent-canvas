import { strict as assert } from "node:assert";
import test from "node:test";
import type { ProviderInstanceRecord, RuntimeAdapter } from "@agent-canvas/shared";
import type { State } from "./types";
import {
  pickerProviderInstances,
  providerInstanceOptionLabel,
  resolveSelectedProviderInstance,
  sortProviderInstances,
  uiToolForKind,
} from "./provider-instance-picker";
import { buildComposerMenuModel } from "./composer-menu-model";

function instance(
  id: string,
  kind: RuntimeAdapter,
  transport: ProviderInstanceRecord["transport"],
  overrides: Partial<ProviderInstanceRecord> = {},
): ProviderInstanceRecord {
  return {
    id,
    kind,
    hostId: "host-1",
    label: id,
    transport,
    config: {},
    enabled: true,
    createdAt: "2026-07-05T00:00:00.000Z",
    updatedAt: "2026-07-05T00:00:00.000Z",
    ...overrides,
  };
}

// The four seeded instances the daemon ships (claude-code, codex-cli,
// codex-app-server, acp-claude-code), plus one disabled instance.
const seeded: ProviderInstanceRecord[] = [
  instance("codex-app-server", "codex-cli", "codex-app-server"),
  instance("claude-code", "claude-code", "claude-pty"),
  instance("claude-sdk", "claude-code", "claude-sdk"),
  instance("codex-cli", "codex-cli", "codex-pty"),
  instance("codex-disabled", "codex-cli", "codex-app-server", { enabled: false }),
];

test("option label surfaces brand + transport, distinguishing the two Codex transports and ACP", () => {
  assert.equal(
    providerInstanceOptionLabel(instance("claude-code", "claude-code", "claude-pty")),
    "Claude · claude-pty",
  );
  assert.equal(
    providerInstanceOptionLabel(instance("codex-cli", "codex-cli", "codex-pty")),
    "Codex · codex-pty",
  );
  assert.equal(
    providerInstanceOptionLabel(instance("codex-app-server", "codex-cli", "codex-app-server")),
    "Codex · codex-app-server",
  );
  assert.equal(
    providerInstanceOptionLabel(instance("claude-sdk", "claude-code", "claude-sdk")),
    "Claude · claude-sdk",
  );
});

test("uiToolForKind maps each kind back to the coarse composer tool slug", () => {
  assert.equal(uiToolForKind("claude-code"), "claude");
  assert.equal(uiToolForKind("codex-cli"), "codex");
});

test("picker list is enabled-only, grouped by kind with defaults first (Codex transports adjacent)", () => {
  const ids = pickerProviderInstances(seeded).map((i) => i.id);
  // Disabled instance excluded.
  assert.ok(!ids.includes("codex-disabled"));
  // Grouped: claude-code kind, then codex-cli kind; default before custom.
  assert.deepEqual(ids, ["claude-code", "claude-sdk", "codex-cli", "codex-app-server"]);
  // Both Codex transports are present and adjacent.
  const codexIndex = ids.indexOf("codex-cli");
  assert.equal(ids[codexIndex + 1], "codex-app-server");
});

test("sortProviderInstances does not mutate its input", () => {
  const input = seeded.slice();
  const before = input.map((i) => i.id);
  sortProviderInstances(input);
  assert.deepEqual(
    input.map((i) => i.id),
    before,
  );
});

test("resolveSelectedProviderInstance falls back to the kind default when nothing is picked", () => {
  const resolved = resolveSelectedProviderInstance({
    instances: seeded,
    cTool: "codex",
    cProviderInstanceId: "",
  });
  assert.equal(resolved.instanceId, "codex-app-server");
  assert.equal(resolved.instance?.id, "codex-app-server");
});

test("resolveSelectedProviderInstance honors an explicit enabled pick over the default", () => {
  const resolved = resolveSelectedProviderInstance({
    instances: seeded,
    cTool: "codex",
    cProviderInstanceId: "codex-app-server",
  });
  assert.equal(resolved.instanceId, "codex-app-server");
  assert.equal(resolved.instance?.transport, "codex-app-server");
});

test("resolveSelectedProviderInstance ignores a disabled/unknown pick and falls back", () => {
  const resolved = resolveSelectedProviderInstance({
    instances: seeded,
    cTool: "codex",
    cProviderInstanceId: "codex-disabled",
  });
  assert.equal(resolved.instanceId, "codex-app-server");
});

function menuModel(overrides: {
  selectedProviderInstanceId?: string;
  toolAvailability?: (tool: string) => { runnable: boolean; meta: string };
  onSelect?: (instance: ProviderInstanceRecord) => void;
  onAddProfile?: () => void;
  onManageProfiles?: () => void;
}) {
  return buildComposerMenuModel({
    state: {
      comboQ: "",
      cProject: "",
      cHost: "round-robin",
      cTool: "claude",
      menu: "tool",
      menuRect: null,
    } as unknown as State,
    projects: [],
    machines: [],
    colors: { violet: "#a371f7" },
    toolColor: { claude: "#d98a4f", codex: "#7aa7e0" },
    toolAvailability: overrides.toolAvailability ?? (() => ({ runnable: true, meta: "" })),
    setComposeValue: () => undefined,
    providerInstances: seeded,
    selectedProviderInstanceId: overrides.selectedProviderInstanceId ?? "",
    selectProviderInstance: overrides.onSelect ?? (() => undefined),
    openAddProfile: overrides.onAddProfile ?? (() => undefined),
    openManageProfiles: overrides.onManageProfiles ?? (() => undefined),
    windowHeight: 800,
  });
}

// The two catalog-editing rows the tool menu always appends after the profiles.
const PROFILE_ACTION_LABELS = ["Add profile", "Manage profiles"];

test("composer profile menu lists every enabled instance incl. BOTH codex transports", () => {
  const model = menuModel({});
  const rows = model.cmItems as { label: string; meta: string }[];
  const labels = rows.map((item) => item.label);
  // Primary text is now each instance's OWN label (here the seed id), profile
  // rows first, then the two catalog-editing action rows.
  assert.deepEqual(labels, [
    "claude-code",
    "claude-sdk",
    "codex-cli",
    "codex-app-server",
    ...PROFILE_ACTION_LABELS,
  ]);
  // The derived brand · transport moved to the subtitle (meta), still keeping
  // both codex transports distinguishable there.
  const metas = rows.map((item) => item.meta);
  assert.ok(metas.includes("Codex · codex-pty"));
  assert.ok(metas.includes("Codex · codex-app-server"));
  // The disabled instance never appears as a row.
  assert.ok(!labels.includes("codex-disabled"));
});

test("a newly created enabled instance surfaces as a picker row (no reload)", () => {
  // Simulate the store adopting the CRUD result: the new custom instance is
  // appended to the enabled catalog. It must then appear in both the sorted
  // picker list AND the composer menu model — the "created -> selectable" path.
  const withCustom = [...seeded, instance("codex-cli-work", "codex-cli", "codex-pty")];
  assert.ok(pickerProviderInstances(withCustom).some((i) => i.id === "codex-cli-work"));

  const modelWithCustom = buildComposerMenuModel({
    state: {
      comboQ: "",
      cProject: "",
      cHost: "round-robin",
      cTool: "codex",
      menu: "tool",
      menuRect: null,
    } as unknown as State,
    projects: [],
    machines: [],
    colors: { violet: "#a371f7" },
    toolColor: { claude: "#d98a4f", codex: "#7aa7e0" },
    toolAvailability: () => ({ runnable: true, meta: "" }),
    setComposeValue: () => undefined,
    providerInstances: withCustom,
    selectedProviderInstanceId: "codex-cli-work",
    selectProviderInstance: () => undefined,
    openAddProfile: () => undefined,
    openManageProfiles: () => undefined,
    windowHeight: 800,
  });
  const rows = modelWithCustom.cmItems as { label: string; check: string; meta: string }[];
  const labels = rows.map((row) => row.label);
  // The seeded default and the new custom instance share the "Codex · codex-pty"
  // transport subtitle but now have DISTINCT primary labels (the fix) — both list.
  assert.ok(labels.includes("codex-cli"));
  assert.ok(labels.includes("codex-cli-work"));
  assert.ok(rows.filter((row) => row.meta === "Codex · codex-pty").length >= 2);
  // The custom instance is the selected row.
  const checked = rows.filter((row) => row.check === "✓").length;
  assert.equal(checked, 1);
});

test("the tool menu appends 'Add profile' + 'Manage profiles' entries", () => {
  let added = 0;
  let managed = 0;
  const model = menuModel({
    onAddProfile: () => (added += 1),
    onManageProfiles: () => (managed += 1),
  });
  const rows = model.cmItems as { label: string; pick: () => void }[];
  rows.find((row) => row.label === "Add profile")!.pick();
  rows.find((row) => row.label === "Manage profiles")!.pick();
  assert.equal(added, 1);
  assert.equal(managed, 1);
});

test("picking a profile row invokes selectProviderInstance with that instance", () => {
  let picked: ProviderInstanceRecord | null = null;
  const model = menuModel({ onSelect: (i) => (picked = i) });
  const appServerRow = model.cmItems.find(
    (item: { label: string }) => item.label === "codex-app-server",
  ) as { pick: () => void };
  appServerRow.pick();
  assert.equal(picked!.id, "codex-app-server");
});

test("the selected profile row is checked", () => {
  const model = menuModel({ selectedProviderInstanceId: "codex-app-server" });
  const rows = model.cmItems as { label: string; check: string }[];
  const checked = rows.filter((row) => row.check === "✓").map((row) => row.label);
  assert.deepEqual(checked, ["codex-app-server"]);
});

test("two instances of the same kind+transport render by distinct labels and are label-searchable", () => {
  // Two codex-app-server profiles that collapse to the SAME derived
  // "Codex · codex-app-server" text; only their CUSTOM labels tell them apart.
  const instances: ProviderInstanceRecord[] = [
    instance("codex-app-server", "codex-cli", "codex-app-server", { label: "Codex (app-server)" }),
    instance("codex-cli-turbo", "codex-cli", "codex-app-server", { label: "Turbo" }),
  ];
  const build = (comboQ: string) =>
    buildComposerMenuModel({
      state: {
        comboQ,
        cProject: "",
        cHost: "round-robin",
        cTool: "codex",
        menu: "tool",
        menuRect: null,
      } as unknown as State,
      projects: [],
      machines: [],
      colors: { violet: "#a371f7" },
      toolColor: { claude: "#d98a4f", codex: "#7aa7e0" },
      toolAvailability: () => ({ runnable: true, meta: "" }),
      setComposeValue: () => undefined,
      providerInstances: instances,
      selectedProviderInstanceId: "",
      selectProviderInstance: () => undefined,
      openAddProfile: () => undefined,
      openManageProfiles: () => undefined,
      windowHeight: 800,
    });
  const profilesOf = (items: unknown[]) =>
    (items as { label: string; meta: string }[]).filter(
      (row) => !PROFILE_ACTION_LABELS.includes(row.label),
    );

  // Distinct primary labels (custom), identical derived subtitle.
  const all = profilesOf(build("").cmItems);
  assert.deepEqual(
    all.map((row) => row.label),
    ["Codex (app-server)", "Turbo"],
  );
  assert.ok(all.every((row) => row.meta === "Codex · codex-app-server"));

  // Searching by the CUSTOM label filters to just that instance — the old derived
  // label had no "turbo" in it, so this search used to match nothing.
  assert.deepEqual(
    profilesOf(build("turbo").cmItems).map((row) => row.label),
    ["Turbo"],
  );

  // Searching by transport still surfaces both.
  assert.deepEqual(
    profilesOf(build("app-server").cmItems)
      .map((row) => row.label)
      .sort(),
    ["Codex (app-server)", "Turbo"],
  );
});

test("a profile whose kind is unavailable is disabled and shows the reason", () => {
  const model = menuModel({
    toolAvailability: (tool) =>
      tool === "codex" ? { runnable: false, meta: "no hosts" } : { runnable: true, meta: "" },
  });
  const codexRow = model.cmItems.find((item: { label: string }) => item.label === "codex-cli") as {
    disabled: boolean;
    meta: string;
  };
  assert.equal(codexRow.disabled, true);
  assert.equal(codexRow.meta, "no hosts");
});
