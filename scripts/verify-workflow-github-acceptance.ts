/** Resumable real-provider acceptance driver; no credentials are printed or persisted here. */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import type { WorkflowPrimitiveInstance } from "@agent-canvas/shared";
import {
  InfisicalHostRuntime,
  InfisicalError,
} from "../packages/daemon/src/secrets/infisical-host-runtime";
import { InfisicalManagement } from "../packages/daemon/src/secrets/infisical-management";
import {
  createManagedCredentialBroker,
  encodeCredentialReference,
} from "../packages/daemon/src/integrations/managed-credential-broker";

if (!process.argv.includes("--live")) throw new Error("Explicit --live acceptance is required.");
const directory = (await readFile("/tmp/workflow-github-acceptance-current", "utf8")).trim();
const markerPath = join(directory, "acceptance.json");
const marker = JSON.parse(await readFile(markerPath, "utf8"));
assert.equal(marker.kind, "workflow-github-acceptance");
const base = "http://127.0.0.1:43931";
async function api(path: string, body?: unknown) {
  const response = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: base, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60000),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(`${path} ${response.status}: ${JSON.stringify(value)}`);
  return value;
}
async function saveMarker() {
  await writeFile(markerPath, JSON.stringify(marker, null, 2) + "\n", { mode: 0o600 });
}
async function github(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const child = Bun.spawn(
    ["gh", "api", path, "--method", method, ...(body === undefined ? [] : ["--input", "-"])],
    {
      stdin: body === undefined ? "ignore" : Buffer.from(JSON.stringify(body)),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [output, errors, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`GitHub ${method} ${path} failed: ${errors}`);
  return output ? JSON.parse(output) : null;
}
const command = process.argv.find((value) => value.startsWith("--phase="))?.slice(8);
if (command === "create-pr") {
  marker.pullRequests ??= [];
  const ordinal = marker.pullRequests.length + 1;
  const branch = `codex/workflow-acceptance-${marker.rootProposal.slice(0, 8)}-${ordinal}`;
  const head = await github(`repos/${marker.repository}/git/ref/heads/main`);
  await github(`repos/${marker.repository}/git/refs`, {
    ref: `refs/heads/${branch}`,
    sha: head.object.sha,
  });
  await github(
    `repos/${marker.repository}/contents/acceptance/change-${ordinal}.md`,
    {
      message: `Workflow acceptance change ${ordinal}`,
      branch,
      content: Buffer.from(
        `# Acceptance change ${ordinal}\n\nSynthetic release-plan input for Agent Canvas.\n`,
      ).toString("base64"),
    },
    "PUT",
  );
  const pr = await github(`repos/${marker.repository}/pulls`, {
    title: `[Workflow acceptance] Change ${ordinal}`,
    head: branch,
    base: "main",
    body: "Synthetic change for the user-authorized Agent Canvas workflow v5 acceptance. Verifies cumulative release planning, exact approval snapshots, restart recovery, and the next-release backlog.",
  });
  marker.pullRequests.push({
    ordinal,
    number: pr.number,
    url: pr.html_url,
    branch,
    headSha: pr.head.sha,
  });
  await saveMarker();
  console.log(JSON.stringify(marker.pullRequests.at(-1)));
} else if (command === "merge-pr") {
  const ordinal = Number(process.argv.find((value) => value.startsWith("--ordinal="))?.slice(10));
  const pr = marker.pullRequests?.find(
    (pr: {
      ordinal: number;
      mergedSha?: string;
      number: number;
      headSha: string;
      mergedAt?: string;
    }) => pr.ordinal === ordinal,
  );
  assert.ok(pr && !pr.mergedSha, "Expected an unmerged acceptance PR ordinal.");
  const merged = await github(
    `repos/${marker.repository}/pulls/${pr.number}/merge`,
    {
      sha: pr.headSha,
      merge_method: "merge",
      commit_title: `Merge workflow acceptance change ${ordinal}`,
    },
    "PUT",
  );
  assert.equal(merged.merged, true);
  pr.mergedSha = merged.sha;
  pr.mergedAt = new Date().toISOString();
  await saveMarker();
  console.log(JSON.stringify(pr));
} else if (command === "author-handler") {
  assert.ok(!marker.handlerProposal, "Handler proposal already exists; resume it instead.");
  for (const [id, network, timeoutMs] of [
    ["acceptance-bun", "deny", 15000],
    ["acceptance-github", "allow", 120000],
  ] as const) {
    await api("/api/workflow-primitives/acceptance/environments", {
      id,
      version: 1,
      runtime: "bun",
      execution: { kind: "host", executable: process.execPath, version: Bun.version },
      dependencies: { kind: "none" },
      network,
      timeoutMs,
      maxOutputBytes: 65536,
    });
    await api("/api/workflow-primitives/acceptance/prepare", { id, version: 1 });
  }
  const goal = `Author the pinned handler workflow for real cumulative GitHub release acceptance on ${marker.repository}. Use discover_workflow_primitives and prepare_workflow_primitive to author and publish a Bun script, then update_workflow_proposal with a complete valid schema-v5 workflow titled "Parlour release plan handler". Do not run GitHub commands or execute releases.
Workflow inputs: events (array), workflowContext (object); output: workflowResult (object). One script step "handle", environment acceptance-bun@1, read_only authority. Bind both workflow inputs to script inputs and script workflowResult output to workflow output. No schedules or events required in this handler's own declarations; state belongs to the root caller. Use a manual trigger. Use empty layout and fix any validation errors returned.
Script receives events and workflowContext on stdin. Import workflowPrimitive from './workflow.mjs' and call context for root workflowId, runId and key. Read root run-local state at {workflowId:context.workflowId,scope:'run',runId:context.runId,namespace:'release_plan',key:context.key} through state.read. Prior value is {pullRequests:[{number,title,url,sha,mergedAt}],head:string}. Incoming github.merged event payloads have the same PR fields. Accumulate unique PR numbers, replacing a duplicate only with identical or newer data, and sort by mergedAt then number. For workflow.state.changed, rebuild from the current state even with no new PR. Choose head from the last PR's sha. Never change an already frozen plan. Return {workflowResult:{writes:[{address,expectedRevision:prior?.revision??0,value:{pullRequests,head}}],artifacts:[{name:'release-plan',expectedRevision:currentArtifactRevisionOrZero,content:JSON.stringify({repository:'${marker.repository}',pullRequests,head}),mediaType:'application/json'}],approval:{question:'Publish the accumulated Parlour test release?',inputs:{head,pullRequests},states:[{address,revision:(prior?.revision??0)+1}]}}} via WORKFLOW_OUTPUT_PATH. Determine current artifact revision from input.workflowContext.artifacts, name release-plan. The handler returns writes/approval for atomic engine commit and must not separately commit or publish state. It only generates a plan; release execution will be downstream on another workflow. Preserve every event and avoid duplicate PR entries. Publish exact immutable source using script.publish, then reference the returned script in the graph. Do not ask questions; complete the proposal.`;
  const created = await api("/api/workflows/authoring-proposals", {
    goal,
    hostId: "github-primitives-acceptance",
    runtimeAdapter: "claude-code",
    providerInstanceId: "claude-sdk",
  });
  marker.handlerProposal = created.proposal.id;
  await saveMarker();
  const launch = await api(`/api/workflows/authoring-proposals/${marker.handlerProposal}/launch`, {
    idempotencyKey: `${marker.handlerProposal}:launch`,
  });
  marker.handlerSession = launch.operation.reservedSessionId;
  await saveMarker();
  console.log(JSON.stringify({ proposal: marker.handlerProposal, session: marker.handlerSession }));
} else if (command === "save-handler" || command === "save-root") {
  const kind = command === "save-handler" ? "handler" : "root";
  const proposalId = marker[`${kind}Proposal`];
  const { proposal } = await api(`/api/workflows/authoring-proposals/${proposalId}`);
  assert.ok(proposal.executable);
  assert.deepEqual(
    proposal.issues.filter((issue: { severity: string }) => issue.severity === "error"),
    [],
  );
  if (!proposal.savedWorkflowId)
    await api(`/api/workflows/authoring-proposals/${proposalId}/save`, {
      expectedRevision: proposal.revision,
    });
  const saved = (await api(`/api/workflows/authoring-proposals/${proposalId}`)).proposal;
  const workflowId = saved.savedWorkflowId;
  assert.ok(workflowId);
  marker[`${kind}WorkflowId`] = workflowId;
  await saveMarker();
  const { draft } = await api(`/api/workflows/${workflowId}/draft`);
  const { workflow } = await api(`/api/workflows/${workflowId}`);
  const activated = workflow.activeVersion
    ? await api(`/api/workflows/${workflowId}/versions/${workflow.activeVersion}`)
    : await api(`/api/workflows/${workflowId}/activate`, {
        expectedRevision: draft.revision,
        expectedLayoutRevision: draft.layoutRevision,
      });
  marker[`${kind}Version`] = {
    workflowId,
    version: activated.version.version,
    digest: activated.version.digest,
  };
  await saveMarker();
  if (kind === "handler") {
    const db = new Database(join(directory, "agent-canvas.sqlite"), { readonly: true });
    const session = db
      .prepare("SELECT context_id FROM sessions WHERE id=?")
      .get(marker.handlerSession) as { context_id: string };
    db.close();
    marker.execution = {
      contextId: session.context_id,
      providerInstanceId: "claude-sdk",
      runtimeMode: "approval-required",
      runtimeAdapter: "claude-code",
    };
  }
  await saveMarker();
  console.log(JSON.stringify({ kind, ...marker[`${kind}Version`], execution: marker.execution }));
} else if (command === "author-root") {
  assert.ok(marker.handlerVersion && marker.credentials?.status === "ready");
  assert.ok(!marker.rootProposal, "Root proposal already exists.");
  const goal = `Author a real cumulative release workflow for ${marker.repository}. Discover workflow primitives and use proposal tools only. Publish TWO immutable Bun TypeScript scripts using script.publish and create a complete valid schema-v5 workflow titled "Parlour cumulative release". The plan handler is already activated and pinned: ${JSON.stringify(marker.handlerVersion)}. Existing profiles: acceptance-bun@1 network deny timeout15s, acceptance-github@1 network allow timeout120s.
Declare run state release_plan object; workflow state poll_cursor object. Typed event github.merged payload: {number:integer,title:string,url:string,sha:string,mergedAt:string}, all required, no extra properties. Admission start_or_signal, entityKey literal ${marker.repository}/main, maxPendingEvents 1000. Root inputs empty. Manual trigger. No webhooks yet; these will be added after polling acceptance. No root maxRunDurationMs since plan may await approval for days.
First script is a stateful GitHub polling script. Schedule id github-main-poll, interval everyMs 5000 firstAt ${new Date().toISOString()}, using acceptance-github@1. Declared inputs repository '${marker.repository}', branch 'main'. Credential reference on both polling action AND release step must be {integrationId:'${marker.credentials.integrationId}',bindingId:'${marker.credentials.bindingId}',field:'token',environmentVariable:'GITHUB_TOKEN'}, authority external_write with allowedIntegrationIds ['${marker.credentials.integrationId}']. Never put token values in code/outputs/state/logs. Fetch GitHub HTTPS API with Authorization Bearer process.env.GITHUB_TOKEN, Accept application/vnd.github+json, User-Agent Agent-Canvas-Acceptance. Read schedule stdin input.state for workflow-scope poll_cursor key '${marker.repository}/main'; address workflowId=input.workflow.workflowId. Each poll GET /repos/${marker.repository}/git/ref/heads/main. When no cursor exists, save {lastSha:currentHead,seen:[]} and emit no events. When head equals lastSha output {commit:{writes:[],emit:[]}}. Otherwise paginate /repos/${marker.repository}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=N through all pages; retain merged_at and base.ref==='main'. Use cursor.seen PR numbers to dedupe. Sort newly merged PRs by merged_at then number. Emit one typed event per PR with workflowId, key '${marker.repository}/main', eventId 'github:pr:'+number+':'+merge_commit_sha, type github.merged and payload {number,title,url:html_url,sha:merge_commit_sha,mergedAt:merged_at}. Advance lastSha and seen using expectedRevision cursor?.revision??0 in the SAME returned commit as emit. Never mutate directly; the schedule worker owns transaction and idempotency key. Throw on API errors, cap detected batch at100, and do NOT advance cursor past events not emitted. Baseline is an empty initialized test repo; five PRs will merge after first cursor creation.
Root steps: event_loop id plan, no dependencies, no inputPorts, outputPorts head:string and pullRequests:array(objects). Handlers for github.merged AND workflow.state.changed pinned to ${JSON.stringify(marker.handlerVersion)}, eventsInputId events, batchSize100, completion approval, handlerBudget timeoutMs30000,maxChildRuns10. Then script id release dependsOn plan always, inputPorts head:string,pullRequests:array(objects), outputPorts releasedHead:string,releaseUrl:string,pullRequestCount:integer. Use acceptance-github@1 with declared credential/authority above. Bind plan outputs to release inputs and release outputs to root outputs.
Release script uses named import {workflowPrimitive} from './workflow.mjs'; call context to get runId and snapshot. Read JSON stdin inputs; assert head matches context.snapshot.inputs.head and matches 40 lowercase hex. Use tag 'workflow-acceptance-'+context.runId. For acceptance, log 'execution-window-open' then wait45 seconds so a sixth real merge can arrive while execution is active. POST /repos/${marker.repository}/releases with tag_name:tag,target_commitish:input.head,name:'Workflow acceptance '+tag,body listing frozen PR numbers/titles,prerelease:true,make_latest:'false'. If tag already exists, verify GET /git/ref/tags/{tag} resolves to input.head and reuse GET /releases/tags/{tag}; never release a different commit or blindly retry an uncertain POST. Validate response and GET tag reference target sha exactly equals frozen head; output {releasedHead:input.head,releaseUrl:release.html_url,pullRequestCount:input.pullRequests.length} to WORKFLOW_OUTPUT_PATH. Do not call any GitHub endpoint during authoring or execute release now. Publish source then reference returned immutable digests. Use empty layout and fix all proposal validation errors. Complete the proposal without questions.`;
  const created = await api("/api/workflows/authoring-proposals", {
    goal,
    hostId: "github-primitives-acceptance",
    runtimeAdapter: "claude-code",
    providerInstanceId: "claude-sdk",
  });
  marker.rootProposal = created.proposal.id;
  await saveMarker();
  const launch = await api(`/api/workflows/authoring-proposals/${marker.rootProposal}/launch`, {
    idempotencyKey: `${marker.rootProposal}:launch`,
  });
  marker.rootSession = launch.operation.reservedSessionId;
  await saveMarker();
  console.log(JSON.stringify({ proposal: marker.rootProposal, session: marker.rootSession }));
} else if (command === "deploy") {
  assert.ok(marker.rootVersion && marker.execution);
  const deployment = await api(`/api/workflow-primitives/${marker.rootWorkflowId}/deploy`, {
    version: marker.rootVersion.version,
    expectedDigest: marker.rootVersion.digest,
    execution: marker.execution,
    inputs: {},
    reason: `User-authorized real GitHub acceptance on ${marker.repository}`,
  });
  marker.deployment = deployment;
  await saveMarker();
  console.log(JSON.stringify({ deployment }));
} else if (command === "inspect") {
  const value = await api(`/api/workflow-primitives/${marker.rootWorkflowId}`);
  await writeFile(join(directory, "latest-inspection.json"), JSON.stringify(value, null, 2));
  console.log(
    JSON.stringify({
      state: value.state,
      schedules: value.schedules,
      instances: value.instances.map(
        (
          x: WorkflowPrimitiveInstance & {
            inbox: unknown[];
            backlog: unknown[];
            approval?: unknown;
            artifacts: unknown[];
            handlers: unknown[];
          },
        ) => ({
          runId: x.runId,
          phase: x.phase,
          processedSequence: x.processedSequence,
          inbox: x.inbox.length,
          backlog: x.backlog.length,
          diagnostic: x.diagnostic,
          approval: x.approval,
          artifacts: x.artifacts,
          handlers: x.handlers,
        }),
      ),
    }),
  );
} else if (command === "credentials") {
  assert.ok(!marker.credentials, "Acceptance credentials already provisioned.");
  const gh = Bun.spawnSync(["gh", "api", "user", "--jq", ".login"]);
  assert.equal(gh.exitCode, 0);
  assert.equal(gh.stdout.toString().trim(), marker.account);
  const tokenResult = Bun.spawnSync(["gh", "auth", "token", "--user", marker.account]);
  assert.equal(tokenResult.exitCode, 0, "GitHub credential lookup failed.");
  const token = tokenResult.stdout.toString().trim();
  assert.ok(token);
  const runtime = new InfisicalHostRuntime();
  const config = await runtime.connection();
  assert.ok(config.identityId);
  const management = new InfisicalManagement(runtime);
  const project = await management.createProject(
    "Workflow GitHub release acceptance",
    `ac-github-acceptance-${Date.now()}`,
  );
  // Persist cleanup identity before the first secret write.
  marker.credentials = {
    projectId: project.id,
    integrationId: "github-parlour-acceptance",
    bindingId: "github-parlour-acceptance-token",
    status: "preparing",
  };
  await saveMarker();
  await management.addProjectMembership(config.identityId, project.id, "member");
  const broker = await createManagedCredentialBroker(runtime);
  const ref = encodeCredentialReference({
    connection: "default",
    projectId: project.id,
    environment: "dev",
    path: "/",
    key: "GITHUB_ACCEPTANCE",
  });
  const deadline = Date.now() + 75000;
  for (;;) {
    try {
      await broker.put(ref, { token });
      break;
    } catch (error) {
      if (!(error instanceof InfisicalError) || error.status !== 403 || Date.now() >= deadline)
        throw error;
      await Bun.sleep(2000);
    }
  }
  const db = new Database(join(directory, "agent-canvas.sqlite"));
  try {
    const at = new Date().toISOString();
    db.prepare(
      `INSERT INTO integration_authorization_bindings
      (id,integration_instance_id,requirement_id,authorization_profile_id,host_id,state,capabilities_json,scopes_json,subject_json,secret_ref,issued_at,expires_at,last_verified_at,last_refresh_at,reauthentication_reason,created_at,updated_at)
      VALUES(?,?,?,'token','github-primitives-acceptance','active','["github.release"]','["repo"]',?,?,?,NULL,?,NULL,NULL,?,?)`,
    ).run(
      marker.credentials.bindingId,
      marker.credentials.integrationId,
      "github-parlour-acceptance-requirement",
      JSON.stringify({ repository: marker.repository, account: marker.account }),
      ref,
      at,
      at,
      at,
      at,
    );
  } finally {
    db.close();
  }
  marker.credentials.status = "ready";
  await saveMarker();
  console.log(
    JSON.stringify({
      credentialProvider: config.siteUrl,
      projectId: project.id,
      bindingId: marker.credentials.bindingId,
      status: "ready",
    }),
  );
} else if (command === "cleanup") {
  // This phase only removes resources whose identities were persisted by this driver.
  marker.cleanup ??= { startedAt: new Date().toISOString() };
  await saveMarker();
  for (const [workflowId, version] of [
    [marker.rootWorkflowId, marker.rootVersion],
    [marker.herald?.workflowId, marker.herald?.version],
  ]) {
    if (!workflowId || !version) continue;
    await api(`/api/workflow-primitives/${workflowId}/deployment-status`, {
      version: version.version,
      expectedDigest: version.digest,
      enabled: false,
      reason:
        "Real GitHub acceptance complete; preserve pending plans and stop temporary processing",
    });
  }
  marker.cleanup.deploymentsPaused = true;
  await saveMarker();
  if (marker.rootWorkflowId) {
    await api(`/api/workflow-primitives/${marker.rootWorkflowId}/schedules`, {
      id: "github-main-poll",
      enabled: false,
    });
    marker.cleanup.schedulePaused = true;
    await saveMarker();
  }
  const sourceId = marker.herald?.sourceId;
  if (sourceId) {
    const { source } = await api(`/api/workflows/external-triggers/sources/${sourceId}`);
    if (source.status !== "disabled")
      await api(`/api/workflows/external-triggers/sources/${sourceId}/status`, {
        expectedSourceRevision: source.sourceRevision,
        status: "disabled",
      });
    marker.cleanup.receptionDisabled = true;
    await saveMarker();
  }
  const hookId = marker.herald?.hook?.id;
  if (hookId && !marker.cleanup.hookDeleted) {
    const hooks: Array<{ id: number }> = await github(`repos/${marker.repository}/hooks`);
    if (hooks.some((hook) => hook.id === hookId))
      await github(`repos/${marker.repository}/hooks/${hookId}`, undefined, "DELETE");
    marker.cleanup.hookDeleted = true;
    await saveMarker();
  }
  if (marker.credentials?.projectId && !marker.cleanup.credentialProjectDeleted) {
    const db = new Database(join(directory, "agent-canvas.sqlite"));
    try {
      db.prepare(
        "UPDATE integration_authorization_bindings SET state='revoked',updated_at=? WHERE id=? AND integration_instance_id=?",
      ).run(
        new Date().toISOString(),
        marker.credentials.bindingId,
        marker.credentials.integrationId,
      );
    } finally {
      db.close();
    }
    const management = new InfisicalManagement(new InfisicalHostRuntime());
    await management.deleteProject(marker.credentials.projectId);
    marker.cleanup.credentialProjectDeleted = true;
    marker.cleanup.bindingRevoked = true;
    await saveMarker();
  }
  marker.cleanup.completedAt = new Date().toISOString();
  await saveMarker();
  console.log(JSON.stringify(marker.cleanup));
} else if (command === "status") {
  for (const key of ["handlerProposal", "rootProposal"]) {
    if (!marker[key]) continue;
    const { proposal } = await api(`/api/workflows/authoring-proposals/${marker[key]}`);
    console.log(
      JSON.stringify({
        key,
        id: proposal.id,
        revision: proposal.revision,
        issues: proposal.issues,
        steps: proposal.executable?.steps.map((s: { id: string; kind: string }) => ({
          id: s.id,
          kind: s.kind,
        })),
        savedWorkflowId: proposal.savedWorkflowId,
        sessionId: proposal.sessionId,
      }),
    );
  }
} else {
  throw new Error(
    "Unknown phase. Use --phase=author-handler, save-handler, author-root, save-root, credentials, deploy, inspect, create-pr, merge-pr, cleanup, or status.",
  );
}
