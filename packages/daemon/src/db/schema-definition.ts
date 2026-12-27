export const DAEMON_SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    address TEXT NOT NULL,
    daemon_version TEXT NOT NULL,
    capabilities_json TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    status TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS filesystem_contexts (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    path TEXT NOT NULL,
    type TEXT NOT NULL,
    label TEXT NOT NULL,
    repo_json TEXT,
    owner_session_id TEXT,
    created_from_context_id TEXT,
    managed_by TEXT,
    cleanup_policy TEXT,
    created_at TEXT NOT NULL,
    last_used_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    placement_owner_host_id TEXT,
    placement_epoch INTEGER NOT NULL DEFAULT 0 CHECK (placement_epoch >= 0),
    context_id TEXT NOT NULL,
    runtime_adapter TEXT NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    context_mode TEXT,
    context_package_id TEXT,
    launch_options_json TEXT,
    adapter_session_id TEXT,
    parent_session_id TEXT,
    adapter_parent_session_id TEXT,
    forked_at TEXT,
    disposition TEXT NOT NULL DEFAULT 'open',
    disposition_at TEXT,
    context_snapshot_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    stopped_at TEXT
  );

  CREATE TABLE IF NOT EXISTS session_tombstones (
    session_id TEXT PRIMARY KEY,
    deleted_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS github_pull_requests (
    id TEXT PRIMARY KEY,
    github_host TEXT NOT NULL,
    repository_id TEXT NOT NULL,
    repository_node_id TEXT,
    repository_full_name TEXT NOT NULL,
    number INTEGER NOT NULL,
    node_id TEXT,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    author_login TEXT,
    state TEXT NOT NULL,
    is_draft INTEGER NOT NULL DEFAULT 0,
    head_ref TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    base_ref TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT,
    merged_at TEXT,
    last_synced_at TEXT NOT NULL,
    UNIQUE (github_host, repository_id, number)
  );

  CREATE INDEX IF NOT EXISTS idx_github_pull_requests_state_synced
    ON github_pull_requests (state, last_synced_at);

  CREATE TABLE IF NOT EXISTS session_pull_requests (
    session_id TEXT NOT NULL,
    pull_request_id TEXT NOT NULL,
    attribution TEXT NOT NULL,
    evidence_source TEXT NOT NULL,
    provider_instance_id TEXT,
    provider_kind TEXT,
    tool_call_id TEXT,
    first_detected_at TEXT NOT NULL,
    confirmed_at TEXT NOT NULL,
    PRIMARY KEY (session_id, pull_request_id)
  );

  CREATE INDEX IF NOT EXISTS idx_session_pull_requests_pull_request
    ON session_pull_requests (pull_request_id, session_id);

  CREATE TABLE IF NOT EXISTS github_pull_request_candidates (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    github_host TEXT NOT NULL,
    repository_full_name TEXT,
    pull_request_number INTEGER,
    pull_request_url TEXT,
    head_ref TEXT,
    attribution TEXT NOT NULL,
    evidence_source TEXT NOT NULL,
    provider_instance_id TEXT,
    provider_kind TEXT,
    tool_call_id TEXT,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_github_pull_request_candidates_pending
    ON github_pull_request_candidates (state, next_attempt_at);

  CREATE TABLE IF NOT EXISTS github_pull_request_status_history (
    id TEXT PRIMARY KEY,
    pull_request_id TEXT NOT NULL,
    previous_state TEXT,
    state TEXT NOT NULL,
    observed_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_github_pull_request_status_history_pr
    ON github_pull_request_status_history (pull_request_id, observed_at, id);

  CREATE TABLE IF NOT EXISTS session_launch_operations (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL,
    request_json TEXT NOT NULL,
    host_id TEXT NOT NULL,
    repository_key TEXT NOT NULL,
    reserved_session_id TEXT NOT NULL UNIQUE,
    phase TEXT NOT NULL,
    message TEXT NOT NULL,
    session_id TEXT,
    effective_runtime_mode TEXT,
    error TEXT,
    attempt INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_session_launch_operations_phase_created
    ON session_launch_operations (phase, created_at, id);

  CREATE INDEX IF NOT EXISTS idx_session_launch_operations_repository
    ON session_launch_operations (repository_key, phase, created_at, id);

  CREATE TABLE IF NOT EXISTS session_relocation_operations (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL,
    session_id TEXT NOT NULL,
    source_host_id TEXT NOT NULL,
    target_host_id TEXT NOT NULL,
    target_workspace_path TEXT,
    base_placement_epoch INTEGER NOT NULL CHECK (base_placement_epoch >= 0),
    target_placement_epoch INTEGER NOT NULL CHECK (target_placement_epoch > base_placement_epoch),
    phase TEXT NOT NULL,
    message TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0,
    continuity_mode TEXT CHECK (continuity_mode IS NULL OR continuity_mode IN ('exact', 'replay')),
    target_adapter_session_id TEXT,
    quiesce_ref TEXT,
    checkpoint_ref TEXT,
    workspace_transfer_ref TEXT,
    import_ref TEXT,
    validation_ref TEXT,
    provider_metadata_json TEXT,
    error TEXT,
    rollback_error TEXT,
    failure_phase TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    committed_at TEXT,
    completed_at TEXT,
    rolled_back_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_session_relocation_operations_session_created
    ON session_relocation_operations (session_id, created_at DESC, id DESC);

  CREATE UNIQUE INDEX IF NOT EXISTS idx_session_relocation_operations_active_session
    ON session_relocation_operations (session_id)
    WHERE phase NOT IN ('completed', 'failed');

  CREATE TABLE IF NOT EXISTS workspace_cleanup_operations (
    id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    context_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    repository_key TEXT NOT NULL,
    path TEXT NOT NULL,
    phase TEXT NOT NULL,
    message TEXT NOT NULL,
    removed INTEGER,
    hooks_json TEXT,
    error TEXT,
    owner_session_id TEXT,
    cleanup_intent TEXT,
    cleanup_intent_id TEXT,
    discard_changes INTEGER NOT NULL DEFAULT 0,
    attempt INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    next_attempt_at TEXT,
    supersedes_operation_id TEXT,
    superseded_by_operation_id TEXT,
    lineage_projected_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_workspace_cleanup_operations_phase_created
    ON workspace_cleanup_operations (phase, created_at, id);

  CREATE INDEX IF NOT EXISTS idx_workspace_cleanup_operations_repository
    ON workspace_cleanup_operations (repository_key, phase, created_at, id);

  CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    type TEXT NOT NULL,
    level TEXT NOT NULL,
    summary TEXT NOT NULL,
    body TEXT,
    timestamp TEXT NOT NULL,
    raw_ref TEXT
  );

  CREATE TABLE IF NOT EXISTS runtime_events (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    event_json TEXT NOT NULL,
    timestamp TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_runtime_events_session_seq
    ON runtime_events (session_id, seq);

  CREATE TABLE IF NOT EXISTS runtime_file_cursors (
    source TEXT NOT NULL,
    state_key TEXT NOT NULL,
    session_id TEXT NOT NULL,
    cursor_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (source, state_key)
  );

  CREATE INDEX IF NOT EXISTS idx_runtime_file_cursors_session
    ON runtime_file_cursors (session_id);

  CREATE TABLE IF NOT EXISTS session_usage (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    host_id TEXT,
    runtime_adapter TEXT,
    session_title TEXT,
    session_status TEXT,
    source TEXT NOT NULL,
    scope TEXT NOT NULL,
    input_tokens INTEGER NOT NULL,
    cached_input_tokens INTEGER NOT NULL,
    cache_creation_input_tokens INTEGER NOT NULL,
    cache_read_input_tokens INTEGER NOT NULL,
    cache_write_input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    reasoning_output_tokens INTEGER NOT NULL,
    total_tokens INTEGER NOT NULL,
    total_cost_usd REAL,
    duration_ms INTEGER,
    num_turns INTEGER,
    service_tier TEXT,
    model TEXT,
    metadata_json TEXT,
    usage_relation TEXT NOT NULL DEFAULT 'direct',
    usage_kind TEXT,
    child_session_id TEXT,
    timestamp TEXT NOT NULL,
    raw_ref TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_session_usage_timestamp
    ON session_usage (timestamp DESC, id DESC);

  CREATE INDEX IF NOT EXISTS idx_session_usage_session_timestamp
    ON session_usage (session_id, timestamp DESC, id DESC);

  CREATE TABLE IF NOT EXISTS session_usage_daily_rollups (
    bucket_day TEXT NOT NULL,
    session_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    runtime_adapter TEXT NOT NULL,
    session_title TEXT NOT NULL,
    session_status TEXT NOT NULL,
    model TEXT NOT NULL,
    usage_relation TEXT NOT NULL,
    records INTEGER NOT NULL,
    cost_records INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    cached_input_tokens INTEGER NOT NULL,
    cache_creation_input_tokens INTEGER NOT NULL,
    cache_read_input_tokens INTEGER NOT NULL,
    cache_write_input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    reasoning_output_tokens INTEGER NOT NULL,
    total_tokens INTEGER NOT NULL,
    total_cost_usd REAL NOT NULL,
    PRIMARY KEY (
      bucket_day,
      session_id,
      host_id,
      runtime_adapter,
      session_title,
      session_status,
      model,
      usage_relation
    )
  );

  CREATE INDEX IF NOT EXISTS idx_session_usage_rollups_day
    ON session_usage_daily_rollups (bucket_day, session_id);

  CREATE INDEX IF NOT EXISTS idx_session_usage_rollups_session
    ON session_usage_daily_rollups (session_id, bucket_day);

  CREATE INDEX IF NOT EXISTS idx_sessions_status_updated
    ON sessions (status, updated_at DESC, id DESC);

  CREATE INDEX IF NOT EXISTS idx_events_session_timestamp
    ON events (session_id, timestamp DESC, id DESC);

  CREATE TABLE IF NOT EXISTS fleet_bootstrap_cache (
    host_id TEXT PRIMARY KEY,
    bootstrap_json TEXT,
    observed_at TEXT,
    last_attempt_at TEXT NOT NULL,
    error TEXT
  );

  CREATE TABLE IF NOT EXISTS provider_instances (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    host_id TEXT NOT NULL,
    label TEXT NOT NULL,
    transport TEXT NOT NULL,
    config TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS provider_session_bindings (
    session_id TEXT PRIMARY KEY,
    provider_instance_id TEXT NOT NULL,
    adapter_session_id TEXT,
    resume_cursor TEXT,
    runtime_payload TEXT,
    status TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    repo_url TEXT,
    default_branch TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS project_deployments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    context_id TEXT NOT NULL,
    path TEXT NOT NULL,
    branch TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    dirty INTEGER NOT NULL,
    worktrees INTEGER NOT NULL,
    synced_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS library_skill_translations (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL,
    source_harness TEXT NOT NULL,
    target_harness TEXT NOT NULL,
    source_variant_id TEXT,
    target_variant_id TEXT,
    host_id TEXT NOT NULL,
    context_id TEXT NOT NULL,
    source_path TEXT NOT NULL,
    staging_path TEXT NOT NULL,
    target_path TEXT NOT NULL,
    source_hash TEXT,
    target_hash TEXT,
    output_hash TEXT,
    session_id TEXT,
    status TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    promoted_at TEXT
  );

  CREATE TABLE IF NOT EXISTS library_skill_variants (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL,
    name TEXT NOT NULL,
    harness TEXT NOT NULL,
    source TEXT NOT NULL,
    scope TEXT NOT NULL,
    host_id TEXT NOT NULL,
    context_id TEXT,
    locator TEXT NOT NULL,
    path TEXT,
    registry_id TEXT,
    version TEXT NOT NULL,
    hash TEXT NOT NULL,
    files_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS library_managed_skills (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL,
    name TEXT NOT NULL,
    desc TEXT NOT NULL,
    revision TEXT NOT NULL,
    files_json TEXT NOT NULL,
    owner_host_id TEXT NOT NULL,
    source_variant_ids_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_library_managed_skills_owner_skill
    ON library_managed_skills (owner_host_id, skill_id);

  CREATE TABLE IF NOT EXISTS library_setups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host_id TEXT NOT NULL,
    harness TEXT NOT NULL,
    scope TEXT NOT NULL,
    project_path TEXT,
    context_id TEXT,
    items_json TEXT NOT NULL,
    applied_items_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL,
    last_applied_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS library_presets (
    id TEXT PRIMARY KEY,
    owner_host_id TEXT NOT NULL,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    desc TEXT NOT NULL,
    items_json TEXT NOT NULL,
    target_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS library_mcp_variants (
    id TEXT PRIMARY KEY,
    mcp_id TEXT NOT NULL,
    name TEXT NOT NULL,
    harness TEXT NOT NULL,
    scope TEXT NOT NULL,
    host_id TEXT NOT NULL,
    context_id TEXT,
    path TEXT NOT NULL,
    project_path TEXT,
    transport TEXT NOT NULL,
    version TEXT NOT NULL,
    hash TEXT NOT NULL,
    env_json TEXT NOT NULL,
    command TEXT,
    args_json TEXT NOT NULL,
    url TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS library_mcp_definitions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    desc TEXT NOT NULL,
    transport TEXT NOT NULL,
    source TEXT NOT NULL,
    repo TEXT,
    version TEXT NOT NULL,
    command TEXT,
    args_json TEXT NOT NULL,
    url TEXT,
    env_json TEXT NOT NULL,
    headers_json TEXT NOT NULL,
    install_command TEXT,
    raw_configs_json TEXT NOT NULL,
    secret_requirements_json TEXT NOT NULL DEFAULT '[]',
    discovered_from_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS library_mcp_activations (
    id TEXT PRIMARY KEY,
    definition_id TEXT NOT NULL,
    name TEXT NOT NULL,
    harness TEXT NOT NULL,
    scope TEXT NOT NULL,
    host_id TEXT NOT NULL,
    context_id TEXT,
    path TEXT NOT NULL,
    project_path TEXT,
    transport TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    status TEXT NOT NULL,
    hash TEXT NOT NULL,
    env_json TEXT NOT NULL,
    headers_json TEXT NOT NULL,
    command TEXT,
    args_json TEXT NOT NULL,
    url TEXT,
    raw_config TEXT NOT NULL,
    last_error TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS library_mcp_secret_bindings (
    definition_id TEXT NOT NULL,
    slot_id TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (definition_id, slot_id)
  );

  CREATE TABLE IF NOT EXISTS library_skill_translation_links (
    id TEXT PRIMARY KEY,
    skill_id TEXT NOT NULL,
    source_variant_id TEXT NOT NULL,
    target_variant_id TEXT NOT NULL,
    source_harness TEXT NOT NULL,
    target_harness TEXT NOT NULL,
    host_id TEXT NOT NULL,
    source_baseline_hash TEXT NOT NULL,
    target_baseline_hash TEXT NOT NULL,
    last_translation_id TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS attention_items (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    session_id TEXT,
    node_id TEXT,
    type TEXT NOT NULL,
    severity TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    suggested_actions_json TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT,
    state TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS canvases (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS objects (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT,
    referenced_record_kind TEXT,
    referenced_record_id TEXT,
    content_json TEXT,
    metadata_json TEXT,
    status TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );

  CREATE TABLE IF NOT EXISTS relations (
    id TEXT PRIMARY KEY,
    source_object_id TEXT NOT NULL,
    target_object_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    origin TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    rationale TEXT,
    metadata_json TEXT
  );

  CREATE TABLE IF NOT EXISTS source_relation_tombstones (
    relation_id TEXT PRIMARY KEY,
    source_item_id TEXT NOT NULL,
    prior_status TEXT NOT NULL CHECK (prior_status IN ('proposed', 'confirmed', 'rejected')),
    archived_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS source_presentation_tombstones (
    presentation_id TEXT PRIMARY KEY,
    source_item_id TEXT NOT NULL,
    archived_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS presentations (
    id TEXT PRIMARY KEY,
    canvas_id TEXT NOT NULL,
    object_id TEXT,
    kind TEXT NOT NULL,
    shape_type TEXT,
    x REAL NOT NULL,
    y REAL NOT NULL,
    width REAL NOT NULL,
    height REAL NOT NULL,
    rotation REAL NOT NULL DEFAULT 0,
    parent_presentation_id TEXT,
    stacking_index TEXT,
    title TEXT,
    color TEXT,
    metadata_json TEXT,
    status TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS edge_presentations (
    id TEXT PRIMARY KEY,
    canvas_id TEXT NOT NULL,
    relation_id TEXT NOT NULL,
    source_presentation_id TEXT NOT NULL,
    target_presentation_id TEXT NOT NULL,
    port TEXT NOT NULL,
    style TEXT NOT NULL,
    routing TEXT NOT NULL,
    arrow_props_json TEXT,
    status TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_edge_presentations_canvas
    ON edge_presentations (canvas_id, status);

  CREATE INDEX IF NOT EXISTS idx_edge_presentations_relation
    ON edge_presentations (relation_id, status);

  CREATE TABLE IF NOT EXISTS canvas_document_mutations (
    canvas_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_json TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (canvas_id, idempotency_key)
  );

  CREATE TABLE IF NOT EXISTS canvas_schema_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    objective TEXT NOT NULL,
    status TEXT NOT NULL,
    instructions TEXT,
    context_policy_json TEXT,
    permissions_json TEXT,
    default_agent_policy_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS context_packages (
    id TEXT PRIMARY KEY,
    scope_json TEXT NOT NULL,
    objective TEXT NOT NULL,
    package_json TEXT NOT NULL,
    token_estimate INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS agent_tasks (
    id TEXT PRIMARY KEY,
    workspace_id TEXT,
    scope_json TEXT NOT NULL,
    objective TEXT NOT NULL,
    status TEXT NOT NULL,
    context_package_id TEXT NOT NULL,
    agent_kind TEXT NOT NULL,
    permissions_json TEXT,
    diagnostic TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY,
    agent_task_id TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    object_patches_json TEXT NOT NULL,
    relation_patches_json TEXT NOT NULL,
    membership_patches_json TEXT NOT NULL,
    presentation_hints_json TEXT,
    patch_results_json TEXT,
    created_at TEXT NOT NULL,
    reviewed_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_agent_tasks_workspace
    ON agent_tasks (workspace_id, status);

  CREATE INDEX IF NOT EXISTS idx_proposals_agent_task
    ON proposals (agent_task_id, status);

  CREATE INDEX IF NOT EXISTS idx_objects_referenced_record
    ON objects (referenced_record_kind, referenced_record_id);

  CREATE INDEX IF NOT EXISTS idx_relations_source
    ON relations (source_object_id, kind, status);

  CREATE INDEX IF NOT EXISTS idx_relations_target
    ON relations (target_object_id, kind, status);

  CREATE INDEX IF NOT EXISTS idx_presentations_canvas
    ON presentations (canvas_id, status);

  CREATE INDEX IF NOT EXISTS idx_presentations_object
    ON presentations (object_id, status);

  CREATE TABLE IF NOT EXISTS data_connections (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    connector_host_id TEXT NOT NULL,
    non_secret_config_json TEXT NOT NULL,
    credential_binding_ref TEXT,
    sync_policy_json TEXT NOT NULL,
    status TEXT NOT NULL,
    last_checked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS integration_definitions (
    id TEXT PRIMARY KEY,
    provider_key TEXT NOT NULL,
    label TEXT NOT NULL,
    description TEXT NOT NULL,
    version INTEGER NOT NULL,
    source TEXT NOT NULL,
    config_schema_json TEXT NOT NULL,
    ui_hints_json TEXT NOT NULL,
    capability_profiles_json TEXT NOT NULL,
    authorization_profiles_json TEXT NOT NULL,
    routes_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS integration_instances (
    id TEXT PRIMARY KEY,
    definition_id TEXT NOT NULL,
    definition_version INTEGER NOT NULL,
    label TEXT NOT NULL,
    host_id TEXT NOT NULL,
    non_secret_config_json TEXT NOT NULL,
    legacy_resource_refs_json TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_integration_instances_definition
    ON integration_instances (definition_id, status);

  CREATE TABLE IF NOT EXISTS integration_setup_plans (
    id TEXT PRIMARY KEY,
    objective TEXT NOT NULL,
    definition_id TEXT NOT NULL,
    definition_version INTEGER NOT NULL,
    instance_label TEXT NOT NULL,
    host_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    route_kind TEXT NOT NULL,
    runtime_adapters_json TEXT NOT NULL DEFAULT '[]',
    activation_scope TEXT,
    project_path TEXT,
    capability_profile_ids_json TEXT NOT NULL,
    authorization_profile_ids_json TEXT NOT NULL,
    non_secret_config_json TEXT NOT NULL,
    request_surface TEXT NOT NULL,
    status TEXT NOT NULL,
    blockers_json TEXT NOT NULL,
    route_inventory_json TEXT,
    managed_cli_installation_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_integration_setup_plans_created
    ON integration_setup_plans (created_at DESC);

  CREATE TABLE IF NOT EXISTS managed_cli_installation_requests (
    id TEXT PRIMARY KEY,
    setup_plan_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    plan_digest TEXT NOT NULL,
    state TEXT NOT NULL,
    installed_inventory_json TEXT,
    failure_reason TEXT,
    requested_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    decided_at TEXT,
    completed_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_managed_cli_installation_requests_plan
    ON managed_cli_installation_requests (setup_plan_id, requested_at DESC);

  CREATE TABLE IF NOT EXISTS integration_authorization_requirements (
    id TEXT PRIMARY KEY,
    setup_plan_id TEXT NOT NULL,
    authorization_profile_id TEXT NOT NULL,
    method TEXT NOT NULL,
    risk TEXT NOT NULL,
    fields_json TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    host_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_integration_auth_requirement_plan_profile
    ON integration_authorization_requirements (setup_plan_id, authorization_profile_id);

  CREATE TABLE IF NOT EXISTS integration_authorization_requests (
    id TEXT PRIMARY KEY,
    setup_plan_id TEXT NOT NULL,
    requirement_ids_json TEXT NOT NULL,
    request_surface TEXT NOT NULL,
    state TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    cancelled_at TEXT,
    cancel_handle_digest TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_integration_auth_requests_plan_state
    ON integration_authorization_requests (setup_plan_id, state);

  CREATE TABLE IF NOT EXISTS credential_backend_profiles (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    host_id TEXT NOT NULL,
    state TEXT NOT NULL,
    api_url TEXT NOT NULL,
    project_id TEXT NOT NULL,
    environment TEXT NOT NULL,
    secret_path TEXT NOT NULL,
    bootstrap_secret_ref TEXT,
    cleanup_secret_ref TEXT,
    failure_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    verified_at TEXT,
    revoked_at TEXT
  );

  CREATE TABLE IF NOT EXISTS credential_backend_setup_requests (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    state TEXT NOT NULL,
    request_surface TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    fulfilled_at TEXT,
    cancelled_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_credential_backend_setup_requests_profile
    ON credential_backend_setup_requests (profile_id, state, created_at DESC);

  CREATE TABLE IF NOT EXISTS integration_authorization_bindings (
    id TEXT PRIMARY KEY,
    integration_instance_id TEXT NOT NULL,
    requirement_id TEXT NOT NULL,
    authorization_profile_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    state TEXT NOT NULL,
    capabilities_json TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    subject_json TEXT NOT NULL,
    secret_ref TEXT NOT NULL,
    issued_at TEXT,
    expires_at TEXT,
    last_verified_at TEXT,
    last_refresh_at TEXT,
    reauthentication_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS integration_oauth_flows (
    id TEXT PRIMARY KEY,
    authorization_request_id TEXT NOT NULL,
    requirement_id TEXT NOT NULL,
    setup_plan_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    state TEXT NOT NULL,
    state_digest TEXT NOT NULL UNIQUE,
    verifier_secret_ref TEXT NOT NULL,
    human_credential_id TEXT NOT NULL,
    authorization_url TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    error TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_integration_oauth_flows_request
    ON integration_oauth_flows (authorization_request_id, state, created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_integration_auth_bindings_instance_state
    ON integration_authorization_bindings (integration_instance_id, state);

  CREATE TABLE IF NOT EXISTS integration_setup_plan_binding_uses (
    setup_plan_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    authorization_profile_id TEXT NOT NULL,
    approved_by_credential_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (setup_plan_id, binding_id)
  );

  CREATE INDEX IF NOT EXISTS idx_integration_setup_plan_binding_uses_binding
    ON integration_setup_plan_binding_uses (binding_id, setup_plan_id);

  CREATE TABLE IF NOT EXISTS context_capability_grants (
    id TEXT PRIMARY KEY,
    token_digest TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    integration_instance_id TEXT NOT NULL,
    setup_plan_id TEXT NOT NULL,
    route_kind TEXT NOT NULL,
    capability_profile_ids_json TEXT NOT NULL,
    operations_json TEXT NOT NULL,
    resource_scope_json TEXT NOT NULL,
    context_mode TEXT NOT NULL,
    state TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_context_capability_grants_session
    ON context_capability_grants (session_id, state, expires_at);

  CREATE INDEX IF NOT EXISTS idx_context_capability_grants_instance
    ON context_capability_grants (integration_instance_id, state, expires_at);

  CREATE TABLE IF NOT EXISTS agent_session_orchestration_capabilities (
    id TEXT PRIMARY KEY,
    token_digest TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    operations_json TEXT NOT NULL,
    state TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    idle_ttl_seconds INTEGER NOT NULL DEFAULT 28800,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_agent_session_orchestration_capabilities_session
    ON agent_session_orchestration_capabilities (session_id, state, expires_at);

  CREATE TABLE IF NOT EXISTS context_work_templates (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    objective TEXT NOT NULL,
    prompt TEXT NOT NULL,
    runtime_adapter TEXT NOT NULL,
    provider_instance_id TEXT,
    runtime_host_id TEXT,
    filesystem_context_id TEXT,
    project_id TEXT,
    context_mode TEXT NOT NULL,
    context_package_id TEXT,
    context_selection_json TEXT,
    live_capabilities_json TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS context_work_runs (
    id TEXT PRIMARY KEY,
    template_id TEXT,
    parent_run_id TEXT,
    reproduction_of_run_id TEXT,
    form TEXT NOT NULL,
    status TEXT NOT NULL,
    objective TEXT NOT NULL,
    prompt TEXT NOT NULL,
    runtime_adapter TEXT NOT NULL,
    provider_instance_id TEXT,
    runtime_host_id TEXT,
    filesystem_context_id TEXT,
    project_id TEXT,
    context_mode TEXT NOT NULL,
    context_package_id TEXT,
    context_selection_json TEXT,
    live_capabilities_json TEXT NOT NULL,
    capability_grant_ids_json TEXT NOT NULL,
    session_ids_json TEXT NOT NULL,
    route_snapshot_json TEXT NOT NULL,
    runtime_snapshot_json TEXT NOT NULL DEFAULT '[]',
    output_ids_json TEXT NOT NULL,
    diagnostic TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_context_work_runs_created
    ON context_work_runs (created_at DESC);

  CREATE TABLE IF NOT EXISTS context_work_continuations (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    text_sha256 TEXT NOT NULL,
    previous_context_package_id TEXT,
    next_context_package_id TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS context_work_outputs (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    session_id TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    content_ref TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    promoted_source_item_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_context_work_outputs_run
    ON context_work_outputs (run_id, created_at);

  CREATE TABLE IF NOT EXISTS credential_broker_entries (
    secret_ref TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    binding_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_credential_broker_entries_state
    ON credential_broker_entries (state, updated_at);

  CREATE TABLE IF NOT EXISTS human_control_credentials (
    id TEXT PRIMARY KEY,
    credential_id TEXT NOT NULL UNIQUE,
    public_key_base64 TEXT NOT NULL,
    counter INTEGER NOT NULL,
    transports_json TEXT NOT NULL,
    label TEXT NOT NULL,
    rp_id TEXT NOT NULL,
    origin TEXT NOT NULL,
    attestation_format TEXT NOT NULL,
    device_type TEXT NOT NULL,
    backed_up INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );

  CREATE TABLE IF NOT EXISTS human_control_challenges (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    challenge TEXT NOT NULL,
    origin TEXT NOT NULL,
    rp_id TEXT NOT NULL,
    action TEXT,
    action_digest TEXT,
    target_host_id TEXT,
    authorization_request_id TEXT,
    payload_digest TEXT,
    payload_salt TEXT,
    expires_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_human_control_challenges_expiry
    ON human_control_challenges (kind, expires_at, consumed_at);

  CREATE TABLE IF NOT EXISTS human_control_presence_grants (
    id TEXT PRIMARY KEY,
    credential_id TEXT NOT NULL,
    action TEXT NOT NULL,
    action_digest TEXT NOT NULL,
    target_host_id TEXT NOT NULL,
    authorization_request_id TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    consumed_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_human_control_grants_expiry
    ON human_control_presence_grants (expires_at, consumed_at);

  CREATE TABLE IF NOT EXISTS source_items (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    external_url TEXT,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    current_revision_id TEXT,
    state TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    deleted_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_source_items_connection_external
    ON source_items (connection_id, external_id);

  CREATE INDEX IF NOT EXISTS idx_source_items_current_revision
    ON source_items (current_revision_id);

  CREATE TRIGGER IF NOT EXISTS trg_source_items_validate_insert
  BEFORE INSERT ON source_items
  WHEN NEW.state NOT IN (
    'metadata_only', 'source_available', 'capturing', 'ready_on_main',
    'ready_on_host', 'host_bound', 'stale', 'blocked', 'missing', 'deleted'
  )
  BEGIN
    SELECT RAISE(ABORT, 'invalid source item state');
  END;

  CREATE TRIGGER IF NOT EXISTS trg_source_items_validate_update
  BEFORE UPDATE OF state ON source_items
  WHEN NEW.state NOT IN (
    'metadata_only', 'source_available', 'capturing', 'ready_on_main',
    'ready_on_host', 'host_bound', 'stale', 'blocked', 'missing', 'deleted'
  )
  BEGIN
    SELECT RAISE(ABORT, 'invalid source item state');
  END;

  CREATE TABLE IF NOT EXISTS data_connection_credentials (
    connection_id TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS source_revisions (
    id TEXT PRIMARY KEY,
    source_item_id TEXT NOT NULL,
    external_revision TEXT,
    source_updated_at TEXT,
    metadata_json TEXT NOT NULL,
    content_manifest_json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    trust_level TEXT NOT NULL,
    sensitivity TEXT NOT NULL,
    captured_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_source_revisions_item_hash
    ON source_revisions (source_item_id, external_revision, content_hash);

  CREATE TRIGGER IF NOT EXISTS trg_source_revisions_validate_insert
  BEFORE INSERT ON source_revisions
  WHEN NEW.trust_level NOT IN ('user', 'trusted_source', 'untrusted_external')
    OR NEW.sensitivity NOT IN ('public', 'internal', 'confidential', 'restricted')
  BEGIN
    SELECT RAISE(ABORT, 'invalid source revision classification');
  END;

  CREATE TRIGGER IF NOT EXISTS trg_source_revisions_validate_update
  BEFORE UPDATE OF trust_level, sensitivity ON source_revisions
  WHEN NEW.trust_level NOT IN ('user', 'trusted_source', 'untrusted_external')
    OR NEW.sensitivity NOT IN ('public', 'internal', 'confidential', 'restricted')
  BEGIN
    SELECT RAISE(ABORT, 'invalid source revision classification');
  END;

  CREATE TABLE IF NOT EXISTS source_origin_bindings (
    id TEXT PRIMARY KEY,
    source_item_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (
      kind IN ('filesystem_path', 'platform_bookmark', 'connector_identity')
    ),
    host_id TEXT NOT NULL,
    locator_ref TEXT NOT NULL,
    display_hint TEXT,
    filesystem_identity_json TEXT NOT NULL DEFAULT '{}',
    fingerprint_json TEXT NOT NULL DEFAULT '{}',
    availability TEXT NOT NULL CHECK (
      availability IN ('unverified', 'ready', 'unavailable', 'changed', 'error')
    ),
    last_checked_at TEXT,
    last_resolved_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (source_item_id, kind, host_id, locator_ref)
  );

  CREATE INDEX IF NOT EXISTS idx_source_origin_bindings_source
    ON source_origin_bindings (source_item_id, availability);

  CREATE INDEX IF NOT EXISTS idx_source_origin_bindings_host
    ON source_origin_bindings (host_id, availability);

  CREATE TABLE IF NOT EXISTS source_revision_resources (
    id TEXT PRIMARY KEY,
    source_revision_id TEXT NOT NULL,
    blob_sha256 TEXT,
    role TEXT NOT NULL CHECK (
      role IN ('primary', 'attachment', 'extracted_text', 'preview', 'data')
    ),
    file_name TEXT NOT NULL,
    relative_path TEXT,
    declared_media_type TEXT,
    detected_media_type TEXT,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    availability TEXT NOT NULL CHECK (
      availability IN ('managed', 'connector_host_only', 'missing', 'corrupt')
    ),
    created_at TEXT NOT NULL,
    UNIQUE (source_revision_id, ordinal)
  );

  CREATE INDEX IF NOT EXISTS idx_source_revision_resources_revision
    ON source_revision_resources (source_revision_id, ordinal);

  CREATE INDEX IF NOT EXISTS idx_source_revision_resources_blob
    ON source_revision_resources (blob_sha256)
    WHERE blob_sha256 IS NOT NULL;

  CREATE TABLE IF NOT EXISTS source_image_edits (
    source_revision_id TEXT PRIMARY KEY,
    source_item_id TEXT NOT NULL,
    parent_revision_id TEXT NOT NULL,
    save_mode TEXT NOT NULL CHECK (save_mode IN ('update_source', 'create_copy')),
    document_base_revision_id TEXT NOT NULL,
    base_resource_id TEXT NOT NULL,
    flattened_resource_id TEXT NOT NULL,
    edit_document_blob_sha256 TEXT NOT NULL,
    edit_document_media_type TEXT NOT NULL CHECK (
      edit_document_media_type = 'application/vnd.agent-canvas.image-edit+json'
    ),
    edit_document_schema_version INTEGER NOT NULL CHECK (
      edit_document_schema_version = 1
    ),
    editor_version TEXT NOT NULL,
    actor_kind TEXT NOT NULL CHECK (
      actor_kind IN ('user', 'daemon', 'session', 'system')
    ),
    actor_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (source_revision_id, flattened_resource_id),
    UNIQUE (source_revision_id, edit_document_blob_sha256)
  );

  CREATE INDEX IF NOT EXISTS idx_source_image_edits_source
    ON source_image_edits (source_item_id, created_at);

  CREATE INDEX IF NOT EXISTS idx_source_image_edits_document_blob
    ON source_image_edits (edit_document_blob_sha256);

  CREATE TABLE IF NOT EXISTS source_derivations (
    id TEXT PRIMARY KEY,
    source_revision_id TEXT NOT NULL,
    processor TEXT NOT NULL,
    processor_version TEXT NOT NULL,
    configuration_hash TEXT NOT NULL,
    input_manifest_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK (
      state IN ('queued', 'running', 'completed', 'failed', 'cancelled', 'quarantined')
    ),
    durability TEXT NOT NULL CHECK (durability IN ('durable', 'cache')),
    started_at TEXT,
    finished_at TEXT,
    error_code TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (
      source_revision_id,
      processor,
      processor_version,
      configuration_hash,
      input_manifest_hash
    )
  );

  CREATE INDEX IF NOT EXISTS idx_source_derivations_revision
    ON source_derivations (source_revision_id, state);

  CREATE INDEX IF NOT EXISTS idx_source_derivations_state
    ON source_derivations (state, updated_at);

  CREATE TABLE IF NOT EXISTS source_derived_resources (
    id TEXT PRIMARY KEY,
    source_derivation_id TEXT NOT NULL,
    blob_sha256 TEXT NOT NULL,
    role TEXT NOT NULL,
    media_type TEXT NOT NULL,
    file_name TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    created_at TEXT NOT NULL,
    UNIQUE (source_derivation_id, ordinal)
  );

  CREATE INDEX IF NOT EXISTS idx_source_derived_resources_derivation
    ON source_derived_resources (source_derivation_id, ordinal);

  CREATE INDEX IF NOT EXISTS idx_source_derived_resources_blob
    ON source_derived_resources (blob_sha256);

  CREATE TABLE IF NOT EXISTS content_blobs (
    sha256 TEXT PRIMARY KEY,
    size_bytes INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    storage_class TEXT NOT NULL,
    created_at TEXT NOT NULL,
    verified_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS content_replicas (
    blob_sha256 TEXT NOT NULL,
    location_kind TEXT NOT NULL,
    location_id TEXT NOT NULL,
    state TEXT NOT NULL,
    last_verified_at TEXT,
    last_accessed_at TEXT,
    evictable INTEGER NOT NULL,
    error TEXT,
    PRIMARY KEY (blob_sha256, location_kind, location_id)
  );

  CREATE TABLE IF NOT EXISTS content_holds (
    id TEXT PRIMARY KEY,
    blob_sha256 TEXT NOT NULL,
    holder_kind TEXT NOT NULL CHECK (
      holder_kind IN (
        'context_package',
        'agent_run',
        'materialization',
        'transfer',
        'export',
        'backup',
        'restore',
        'derivation',
        'user',
        'gc_quarantine'
      )
    ),
    holder_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    durability TEXT NOT NULL CHECK (durability IN ('durable', 'lease')),
    expires_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (blob_sha256, holder_kind, holder_id, reason)
  );

  CREATE INDEX IF NOT EXISTS idx_content_holds_blob
    ON content_holds (blob_sha256, durability, expires_at);

  CREATE INDEX IF NOT EXISTS idx_content_holds_expiry
    ON content_holds (expires_at)
    WHERE expires_at IS NOT NULL;

  CREATE TABLE IF NOT EXISTS file_imports (
    id TEXT PRIMARY KEY,
    idempotency_key_digest TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    acquisition_channel TEXT NOT NULL CHECK (
      acquisition_channel IN (
        'picker', 'drop', 'paste', 'directory', 'approved_path', 'cli', 'agent'
      )
    ),
    mode TEXT NOT NULL CHECK (
      mode IN ('managed_copy', 'managed_and_tracked', 'reference_only')
    ),
    state TEXT NOT NULL CHECK (
      state IN (
        'created',
        'receiving',
        'paused',
        'received',
        'finalizing',
        'processing',
        'completed',
        'failed',
        'cancelled'
      )
    ),
    trust_level TEXT NOT NULL CHECK (
      trust_level IN ('user', 'trusted_source', 'untrusted_external')
    ),
    sensitivity TEXT NOT NULL CHECK (
      sensitivity IN ('public', 'internal', 'confidential', 'restricted')
    ),
    destination_canvas_id TEXT,
    destination_x REAL,
    destination_y REAL,
    batch_layout TEXT,
    target_source_item_id TEXT,
    part_count INTEGER NOT NULL CHECK (part_count >= 0),
    total_bytes INTEGER NOT NULL CHECK (total_bytes >= 0),
    received_bytes INTEGER NOT NULL CHECK (received_bytes >= 0),
    verified_bytes INTEGER NOT NULL CHECK (verified_bytes >= 0),
    reserved_bytes INTEGER NOT NULL CHECK (reserved_bytes >= 0),
    progress_json TEXT NOT NULL DEFAULT '{}',
    staging_directory_id TEXT,
    source_ready INTEGER NOT NULL DEFAULT 0 CHECK (source_ready IN (0, 1)),
    result_json TEXT,
    failure_code TEXT,
    failure_detail TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (actor_kind, actor_id, idempotency_key_digest)
  );

  CREATE INDEX IF NOT EXISTS idx_file_imports_state
    ON file_imports (state, updated_at);

  CREATE INDEX IF NOT EXISTS idx_file_imports_connection
    ON file_imports (connection_id, created_at);

  CREATE INDEX IF NOT EXISTS idx_file_imports_correlation
    ON file_imports (correlation_id);

  CREATE TABLE IF NOT EXISTS file_import_parts (
    id TEXT PRIMARY KEY,
    file_import_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    state TEXT NOT NULL CHECK (
      state IN ('pending', 'receiving', 'received', 'verified', 'installed', 'failed', 'cancelled')
    ),
    file_name TEXT NOT NULL,
    relative_path TEXT,
    declared_media_type TEXT,
    expected_size_bytes INTEGER NOT NULL CHECK (expected_size_bytes >= 0),
    client_sha256 TEXT,
    received_bytes INTEGER NOT NULL DEFAULT 0 CHECK (received_bytes >= 0),
    verified_bytes INTEGER NOT NULL DEFAULT 0 CHECK (verified_bytes >= 0),
    received_ranges_json TEXT NOT NULL DEFAULT '[]',
    staging_file_id TEXT,
    staging_expires_at TEXT,
    upload_capability_digest TEXT,
    blob_sha256 TEXT,
    source_revision_resource_id TEXT,
    failure_code TEXT,
    failure_detail TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (file_import_id, ordinal)
  );

  CREATE INDEX IF NOT EXISTS idx_file_import_parts_import
    ON file_import_parts (file_import_id, ordinal);

  CREATE INDEX IF NOT EXISTS idx_file_import_parts_state
    ON file_import_parts (state, updated_at);

  CREATE TABLE IF NOT EXISTS ingestion_jobs (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    cursor_json TEXT,
    progress_json TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    error TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS external_data_audit (
    id TEXT PRIMARY KEY,
    action TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_id TEXT,
    connection_id TEXT,
    source_item_id TEXT,
    source_revision_id TEXT,
    context_package_id TEXT,
    materialization_id TEXT,
    source_host_id TEXT,
    target_host_id TEXT,
    bytes INTEGER,
    outcome TEXT NOT NULL,
    policy_decision TEXT,
    detail_json TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_external_data_audit_created
    ON external_data_audit (created_at DESC);

  CREATE INDEX IF NOT EXISTS idx_external_data_audit_connection
    ON external_data_audit (connection_id, created_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS source_search USING fts5(
    source_item_id UNINDEXED,
    source_revision_id UNINDEXED,
    title,
    body,
    metadata,
    tokenize = 'unicode61 remove_diacritics 2'
  );

  CREATE TABLE IF NOT EXISTS provider_write_grants (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    resource_scope TEXT NOT NULL,
    approved_by TEXT NOT NULL,
    state TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_provider_write_grants_lookup
    ON provider_write_grants (connection_id, capability, resource_scope, state, expires_at);

  CREATE TABLE IF NOT EXISTS provider_write_grant_requests (
    id TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    capability TEXT NOT NULL,
    resource_scope TEXT NOT NULL,
    state TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    approved_by TEXT,
    fulfilled_grant_id TEXT,
    requested_by_session_id TEXT,
    context_capability_grant_id TEXT,
    setup_plan_id TEXT,
    request_key_digest TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_provider_write_grant_requests_state
    ON provider_write_grant_requests (state, expires_at);

  CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_write_grant_requests_agent_key
    ON provider_write_grant_requests (requested_by_session_id, request_key_digest)
    WHERE request_key_digest IS NOT NULL;

  CREATE TABLE IF NOT EXISTS context_package_resources (
    id TEXT PRIMARY KEY,
    context_package_id TEXT NOT NULL,
    source_item_id TEXT,
    source_revision_id TEXT,
    blob_sha256 TEXT,
    role TEXT NOT NULL,
    path_hint TEXT,
    required INTEGER NOT NULL,
    delivery TEXT NOT NULL,
    trust_level TEXT NOT NULL,
    sensitivity TEXT NOT NULL,
    inclusion_reason TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_context_package_resources_package
    ON context_package_resources (context_package_id);

  CREATE TABLE IF NOT EXISTS materializations (
    id TEXT PRIMARY KEY,
    context_package_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    session_id TEXT,
    state TEXT NOT NULL,
    root_path TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    lease_expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    cleaned_at TEXT,
    error TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_materializations_package_host
    ON materializations (context_package_id, host_id, state);

  CREATE TABLE IF NOT EXISTS trusted_daemons (
    host_id TEXT PRIMARY KEY,
    public_key_pem TEXT NOT NULL,
    paired_at TEXT NOT NULL,
    approved_roots_json TEXT NOT NULL,
    allowed_runtime_adapters_json TEXT NOT NULL,
    allowed_source_sensitivities_json TEXT NOT NULL DEFAULT '["public","internal"]',
    terminal_permission INTEGER NOT NULL,
    read_only INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pairing_tokens (
    token TEXT PRIMARY KEY,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    used_at TEXT
  );

  -- Durable workflow overseer. A procedure run's immutable signal journal is the
  -- source of truth; every other workflow table is a projection the daemon can
  -- rebuild by replaying that journal through the pure reducer.

  CREATE TABLE IF NOT EXISTS workflow_procedure_definitions (
    procedure_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    digest TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT,
    definition_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (procedure_id, version)
  );

  CREATE TABLE IF NOT EXISTS workflow_workstreams (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    subject_kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    status TEXT NOT NULL,
    active INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_workstreams_active_subject
    ON workflow_workstreams (subject_kind, subject_id)
    WHERE active = 1;

  CREATE TABLE IF NOT EXISTS workflow_procedure_runs (
    id TEXT PRIMARY KEY,
    workstream_id TEXT NOT NULL,
    procedure_id TEXT NOT NULL,
    procedure_version INTEGER NOT NULL,
    procedure_digest TEXT NOT NULL,
    subject_kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    -- The head the run was opened against. The projection carries only the
    -- CURRENT head, so replay needs the opening head recorded separately.
    opening_head_sha TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    status TEXT NOT NULL,
    active INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    terminal_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_runs_active_subject_procedure
    ON workflow_procedure_runs (subject_kind, subject_id, procedure_id)
    WHERE active = 1;

  CREATE INDEX IF NOT EXISTS idx_workflow_runs_workstream
    ON workflow_procedure_runs (workstream_id, created_at);

  -- The only sanctioned window in which durable workflow rows may be cleared: a
  -- portable clean restore. The marker is written and removed inside the same
  -- transaction as the clearing itself, so it never survives the operation and
  -- cannot be left behind by a rollback.
  CREATE TABLE IF NOT EXISTS workflow_restore_markers (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );

  -- Published definitions are frozen: a behavior change publishes a new version
  -- so historical runs keep replaying against the exact graph that produced them.
  -- Editing is never permitted, by anyone, including a restore: restore only
  -- inserts, so there is no legitimate caller for an UPDATE.
  CREATE TRIGGER IF NOT EXISTS workflow_procedure_definitions_immutable
    BEFORE UPDATE ON workflow_procedure_definitions
  BEGIN
    SELECT RAISE(ABORT, 'workflow procedure definitions are immutable');
  END;

  -- Deleting is likewise forbidden to ordinary code, referenced or not. The one
  -- exception is a clean portable restore, which must clear included tables
  -- before reinserting them; it announces itself with the scoped marker above.
  DROP TRIGGER IF EXISTS workflow_procedure_definitions_referenced;

  CREATE TRIGGER IF NOT EXISTS workflow_procedure_definitions_permanent
    BEFORE DELETE ON workflow_procedure_definitions
    WHEN NOT EXISTS (
      SELECT 1 FROM workflow_restore_markers WHERE id = 'portable-clean-restore'
    )
  BEGIN
    SELECT RAISE(ABORT, 'workflow procedure definitions are immutable outside a portable restore');
  END;

  CREATE TABLE IF NOT EXISTS workflow_step_runs (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts_json TEXT NOT NULL,
    eligible_at TEXT,
    timer_id TEXT,
    decision_request_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (run_id, step_id)
  );

  CREATE TABLE IF NOT EXISTS workflow_signals (
    run_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    signal_key TEXT NOT NULL,
    type TEXT NOT NULL,
    source TEXT NOT NULL,
    source_event_id TEXT NOT NULL,
    delivered_by TEXT,
    observed_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    signal_json TEXT NOT NULL,
    PRIMARY KEY (run_id, sequence)
  );

  -- The durable dedup guarantee: one journal row per observed fact per run, so a
  -- redelivery cannot append a second signal even if a caller's in-memory ledger
  -- is wrong.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_signals_run_key
    ON workflow_signals (run_id, signal_key);

  CREATE TABLE IF NOT EXISTS workflow_evidence (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL,
    scope_kind TEXT NOT NULL,
    scope_head_sha TEXT,
    state TEXT NOT NULL,
    produced_by_step_id TEXT,
    produced_by_signal_key TEXT,
    observed_at TEXT NOT NULL,
    invalidated_at TEXT,
    invalidation_reason TEXT,
    detail_json TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_workflow_evidence_run
    ON workflow_evidence (run_id, ordinal);

  CREATE TABLE IF NOT EXISTS workflow_decisions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    step_id TEXT NOT NULL,
    question TEXT NOT NULL,
    options_json TEXT NOT NULL,
    status TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    resolved_at TEXT,
    selected_option_id TEXT,
    decided_by TEXT,
    note TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_workflow_decisions_run
    ON workflow_decisions (run_id, ordinal);

  -- Executable work owed to the outside world. Excluded from portable backup
  -- restore: importing history must never replay mutations.
  CREATE TABLE IF NOT EXISTS workflow_effect_outbox (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    step_id TEXT,
    effect_kind TEXT NOT NULL,
    effect_json TEXT NOT NULL,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL,
    lease_owner TEXT,
    lease_expires_at TEXT,
    available_at TEXT NOT NULL,
    last_error TEXT,
    enqueued_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_workflow_effect_outbox_claimable
    ON workflow_effect_outbox (status, available_at);

  CREATE INDEX IF NOT EXISTS idx_workflow_effect_outbox_run
    ON workflow_effect_outbox (run_id, enqueued_at);
`;
