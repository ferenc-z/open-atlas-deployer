// The Deployer's state (design §12: one SQLite file). Phase 1 keeps the app registry with each
// app's deploy manifests and their history (§4.3, §4.4, D27), the audit log, and emergency sessions.
// Rows are never rewritten: saving a manifest adds a revision, removing an app marks it removed.

import { DatabaseSync } from "node:sqlite";
import type { Diagnosis } from "./diagnose.ts";
import type { DriftItem } from "./drift.ts";
import type { ApiKey } from "./keys.ts";
import type { Rollout } from "./rollout.ts";
import type { Environment, Manifest } from "../compose/generate.ts";
import { changedPaths } from "./jsonpatch.ts";
import { crossAppConflicts, validateManifest } from "../manifest/validate.ts";
import { compareVersions } from "../manifest/version.ts";
import { checkDraftItem, confDirOf, installKey, type DraftCluster, type DraftItem, type DraftReview, type DraftStandalone, type DraftState, type ServiceDraft, type ServiceMember } from "./services/draft.ts";
import type { ServiceConfigBody } from "./services/config.ts";
import type { ConfigFinding } from "./services/configcheck.ts";
import type { DraftChange } from "./services/configedit.ts";
import type { ConfigReview } from "./services/configreview.ts";
import { randomBytes } from "node:crypto";
import { migrateV1, type ModelV2 } from "./services/trace/model.ts";
import type { AnalysisState, AnalysisTrigger, Anomaly, FlowNote, FlowStatus, GateVerdict, Light, TodoAction, TodoSource, TodoState } from "./services/ops-types.ts";

/** A business id (§10.2.4: flw_ + random). */
export const newFlowId = () => `flw_${randomBytes(6).toString("hex")}`;

export interface Actor { id: string; via: "workbench" | "emergency" | "cli" | "key" | "service" }

export interface ManifestRevision { appliesFrom: string; revision: number; savedAt: string; savedBy: string; note: string | null }
/** trial: in UAT for a trial deploy from an assessment (§10.5.1 ⑤), not yet registered by an administrator (⑥). */
export interface RegisteredApp { id: string; name: string; repo: string; addedAt: string; addedBy: string; manifests: ManifestRevision[]; trial: string | null }
export interface AuditEntry { id: number; at: string; actor: string; via: string; action: string; target: string; detail: unknown }

/** A configuration draft (§16.3): changes on a revision; saving makes it the next revision. */
export interface ServiceConfigDraft {
  id: string; service: string; base: number; state: "open" | "saved" | "discarded"; changes: DraftChange[]; note: string | null; findings: ConfigFinding[];
  createdAt: string; createdBy: string; via: string; updatedAt: string; updatedBy: string; savedRevision: number | null;
}
/** What one member's file should be: written by a change (or the import), so it can lag the newest revision. */
/** §16.3: a change of a service. plan, options and progress belong to services/changes.ts. */
export interface ServiceChange {
  id: string; service: string; kind: string; revision: number | null; mode: "rolling" | "full"; phase: string; state: "running" | "paused" | "stopped" | "succeeded" | "rolled-back" | "closed";
  plan: unknown; options: unknown; currentMember: string | null; reason: string | null; message: string | null; progress: unknown; createdAt: string; createdBy: string; via: string; finishedAt: string | null;
}
export interface ServiceChangeStep { change: string; seq: number; member: string | null; step: string; state: "running" | "succeeded" | "failed" | "timed-out"; job: string | null; deadline: string; startedAt: string; finishedAt: string | null; detail: Record<string, unknown> }

export interface ServiceMemberFile {
  member: string; file: string; path: string; expectedSha256: string; revision: number; appliedAt: string; change: string | null; actualSha256: string | null; actualAt: string | null;
}

// S41 step 3: the certificate library. A cert has versions; a version's files, passwords and PEM are one sealed blob that no
// read here returns (nifiCertSealed is for the rollout steps). A service is bound to one version.
export interface CertVersion {
  cert: string; version: number; subject: string; san: { type: string; value: string }[]; issuer: string; notBefore: string; notAfter: string;
  eku: string[] | null; sha256: string; keystoreType: string; truststoreType: string; trusted: number; uploadedAt: string; uploadedBy: string; usedBy: string[];
}
export interface NifiCert { id: string; name: string; ownService: string | null; createdAt: string; createdBy: string; versions: CertVersion[] }
export type NewCertVersion = Omit<CertVersion, "cert" | "version" | "uploadedAt" | "uploadedBy" | "usedBy"> & { sealed: string };
export interface CertBinding { service: string; cert: string; version: number; boundAt: string; boundBy: string }

export class StoreError extends Error {
  readonly code: string;
  readonly details: string[];
  constructor(code: string, message: string, details: string[] = []) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, repo TEXT NOT NULL,
  added_at TEXT NOT NULL, added_by TEXT NOT NULL, removed_at TEXT, removed_by TEXT);
CREATE TABLE IF NOT EXISTS manifests (
  app TEXT NOT NULL REFERENCES apps(id), applies_from TEXT NOT NULL, revision INTEGER NOT NULL,
  body TEXT NOT NULL, saved_at TEXT NOT NULL, saved_by TEXT NOT NULL, note TEXT,
  PRIMARY KEY (app, applies_from, revision));
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, via TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT NOT NULL, detail TEXT);
CREATE TABLE IF NOT EXISTS emergency_sessions (
  token_sha256 TEXT PRIMARY KEY, csrf TEXT NOT NULL, created_at TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, app TEXT NOT NULL, version TEXT NOT NULL, environment TEXT NOT NULL,
  state TEXT NOT NULL, requested_by TEXT NOT NULL, via TEXT NOT NULL, requested_at TEXT NOT NULL, finished_at TEXT,
  from_version TEXT, manifest TEXT, pin_from TEXT, request TEXT NOT NULL, status TEXT, observation TEXT, message TEXT);
CREATE INDEX IF NOT EXISTS jobs_app ON jobs (app, requested_at);
CREATE TABLE IF NOT EXISTS env_revisions (
  app TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, changes TEXT NOT NULL, source TEXT NOT NULL,
  saved_at TEXT NOT NULL, saved_by TEXT NOT NULL, via TEXT NOT NULL, note TEXT, applied_at TEXT, applied_job TEXT,
  PRIMARY KEY (app, revision));
CREATE TABLE IF NOT EXISTS artifacts (
  app TEXT NOT NULL, service TEXT NOT NULL, digest TEXT NOT NULL, version TEXT NOT NULL, ref TEXT NOT NULL,
  origin TEXT NOT NULL, build TEXT, job TEXT NOT NULL, seen_at TEXT NOT NULL,
  PRIMARY KEY (app, service, digest));
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL, sha256 TEXT NOT NULL UNIQUE, owner TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS mcp_requests (
  key_id TEXT NOT NULL, request_id TEXT NOT NULL, tool TEXT NOT NULL, response TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (key_id, request_id));
CREATE TABLE IF NOT EXISTS assessments (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, repo TEXT NOT NULL, app TEXT, version TEXT, state TEXT NOT NULL, requested_by TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS drift (
  key TEXT PRIMARY KEY, app TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS briefs (date TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS component_state (
  app TEXT NOT NULL, component TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (app, component, key));
CREATE TABLE IF NOT EXISTS executor_tokens (
  sha256 TEXT PRIMARY KEY, host TEXT NOT NULL, prefix TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS executor_jobs (
  id TEXT PRIMARY KEY, host TEXT NOT NULL, request TEXT NOT NULL, content TEXT, queued_at TEXT NOT NULL, picked_at TEXT,
  status TEXT, log TEXT NOT NULL DEFAULT '', env_content TEXT, env_content_at TEXT);
CREATE INDEX IF NOT EXISTS executor_jobs_host ON executor_jobs (host, picked_at, queued_at);
CREATE TABLE IF NOT EXISTS executor_hosts (
  host TEXT PRIMARY KEY, heartbeat TEXT, beat_at TEXT, containers TEXT, files TEXT, state_at TEXT);
CREATE TABLE IF NOT EXISTS executor_beats (
  host TEXT NOT NULL, executor TEXT NOT NULL, heartbeat TEXT NOT NULL, beat_at TEXT NOT NULL, PRIMARY KEY (host, executor));
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS environment_revisions (
  revision INTEGER PRIMARY KEY, body TEXT NOT NULL, changes TEXT NOT NULL, source TEXT NOT NULL, saved_at TEXT NOT NULL,
  saved_by TEXT NOT NULL, via TEXT NOT NULL, note TEXT);
CREATE TABLE IF NOT EXISTS nginx_revisions (
  revision INTEGER PRIMARY KEY, body TEXT NOT NULL, sha256 TEXT NOT NULL, saved_at TEXT NOT NULL, saved_by TEXT NOT NULL, note TEXT);
CREATE TABLE IF NOT EXISTS service_standalones (
  id TEXT PRIMARY KEY, service TEXT NOT NULL, profile TEXT NOT NULL, version TEXT NOT NULL, environment TEXT NOT NULL,
  host TEXT NOT NULL, install_dir TEXT NOT NULL, service_user TEXT, start_env TEXT, ports TEXT NOT NULL, web_url TEXT,
  thresholds TEXT, draft TEXT, discovery TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL, removed_at TEXT, removed_by TEXT, conf_dir TEXT);
CREATE TABLE IF NOT EXISTS service_clusters (
  id TEXT PRIMARY KEY, service TEXT NOT NULL, profile TEXT NOT NULL, version TEXT NOT NULL, environment TEXT NOT NULL,
  zookeeper TEXT, zookeeper_root TEXT, web_url TEXT, thresholds TEXT, draft TEXT,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL, removed_at TEXT, removed_by TEXT);
CREATE TABLE IF NOT EXISTS service_nodes (
  cluster TEXT NOT NULL REFERENCES service_clusters(id), host TEXT NOT NULL, install_dir TEXT NOT NULL, service_user TEXT,
  start_env TEXT, control TEXT NOT NULL, ports TEXT NOT NULL, node_address TEXT, discovery TEXT,
  added_at TEXT NOT NULL, removed_at TEXT, conf_dir TEXT, PRIMARY KEY (cluster, host, install_dir));
CREATE TABLE IF NOT EXISTS service_drafts (
  id TEXT PRIMARY KEY, state TEXT NOT NULL, environment TEXT NOT NULL, sources TEXT NOT NULL,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, review TEXT);
CREATE TABLE IF NOT EXISTS service_draft_items (
  draft TEXT NOT NULL REFERENCES service_drafts(id), id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
  updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, PRIMARY KEY (draft, id));
CREATE TABLE IF NOT EXISTS service_configs (
  service TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL, saved_at TEXT NOT NULL,
  saved_by TEXT NOT NULL, via TEXT NOT NULL, note TEXT, base INTEGER, findings TEXT, review TEXT, PRIMARY KEY (service, revision));
CREATE TABLE IF NOT EXISTS service_config_drafts (
  id TEXT PRIMARY KEY, service TEXT NOT NULL, base_revision INTEGER NOT NULL, state TEXT NOT NULL, changes TEXT NOT NULL, note TEXT, findings TEXT,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL, via TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, saved_revision INTEGER);
CREATE INDEX IF NOT EXISTS service_config_drafts_service ON service_config_drafts (service, state);
CREATE TABLE IF NOT EXISTS service_member_files (
  service TEXT NOT NULL, member TEXT NOT NULL, file TEXT NOT NULL, path TEXT NOT NULL, expected_sha256 TEXT NOT NULL, revision INTEGER NOT NULL,
  applied_at TEXT NOT NULL, change TEXT, actual_sha256 TEXT, actual_at TEXT, PRIMARY KEY (service, member, file));
CREATE TABLE IF NOT EXISTS service_changes (
  id TEXT PRIMARY KEY, service TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER, mode TEXT NOT NULL, phase TEXT NOT NULL, state TEXT NOT NULL, plan TEXT NOT NULL,
  options TEXT NOT NULL, current_member TEXT, reason TEXT, message TEXT, progress TEXT NOT NULL, created_at TEXT NOT NULL, created_by TEXT NOT NULL, via TEXT NOT NULL, finished_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS service_changes_active ON service_changes (service) WHERE state IN ('running', 'paused', 'stopped');
CREATE INDEX IF NOT EXISTS service_changes_service ON service_changes (service, created_at);
CREATE TABLE IF NOT EXISTS service_change_steps (
  change TEXT NOT NULL REFERENCES service_changes(id), seq INTEGER NOT NULL, member TEXT, step TEXT NOT NULL, state TEXT NOT NULL, job TEXT, deadline TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT, detail TEXT, PRIMARY KEY (change, seq));
CREATE TABLE IF NOT EXISTS service_samples (
  service TEXT NOT NULL, member TEXT NOT NULL, at TEXT NOT NULL, body TEXT NOT NULL, received_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS service_samples_at ON service_samples (service, member, at);
CREATE TABLE IF NOT EXISTS service_rollups (
  service TEXT NOT NULL, member TEXT NOT NULL, bucket TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (service, member, bucket));
-- pages-rethink §10.2.4 step 1: flow counts, a row per 5-minute bucket, group or S2S port (30 days); source nifi-history:
-- filled in from NiFi's own status history when the service was taken over.
CREATE TABLE IF NOT EXISTS service_flow_counts (
  service TEXT NOT NULL, bucket TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  name TEXT NOT NULL, flowfiles_in INTEGER NOT NULL, flowfiles_out INTEGER NOT NULL,
  bytes_in INTEGER NOT NULL, bytes_out INTEGER NOT NULL, source TEXT NOT NULL, transferred INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (service, kind, ref, bucket));
CREATE INDEX IF NOT EXISTS service_flow_counts_at ON service_flow_counts (service, bucket);
-- Step 1: the topology under root (groups, ports, links between groups, RPGs), a row only when its hash changed (30 days).
CREATE TABLE IF NOT EXISTS service_topology (
  service TEXT NOT NULL, taken_at TEXT NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (service, taken_at));
CREATE TABLE IF NOT EXISTS service_bulletins (
  service TEXT NOT NULL, member TEXT NOT NULL, node TEXT NOT NULL, bulletin_id INTEGER NOT NULL, at TEXT NOT NULL, level TEXT,
  category TEXT, source TEXT, source_type TEXT, message TEXT, received_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS service_bulletins_key ON service_bulletins (service, node, bulletin_id, at);
CREATE INDEX IF NOT EXISTS service_bulletins_at ON service_bulletins (service, at);
CREATE TABLE IF NOT EXISTS service_certs (
  service TEXT NOT NULL, member TEXT NOT NULL, store TEXT NOT NULL, path TEXT, type TEXT, alias TEXT, chain INTEGER,
  subject TEXT, issuer TEXT, not_before TEXT, not_after TEXT, read_at TEXT NOT NULL, error TEXT);
CREATE INDEX IF NOT EXISTS service_certs_member ON service_certs (service, member);
CREATE TABLE IF NOT EXISTS service_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, service TEXT NOT NULL, member TEXT NOT NULL, rule TEXT NOT NULL, level TEXT NOT NULL,
  state TEXT NOT NULL, opened_at TEXT NOT NULL, resolved_at TEXT, detail TEXT, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS service_alerts_open ON service_alerts (service, member, rule) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS service_alerts_at ON service_alerts (service, opened_at);
CREATE TABLE IF NOT EXISTS service_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, service TEXT NOT NULL, member TEXT, at TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT);
CREATE INDEX IF NOT EXISTS service_events_at ON service_events (service, at);
CREATE TABLE IF NOT EXISTS service_facts (
  service TEXT NOT NULL, member TEXT NOT NULL, key TEXT NOT NULL, value TEXT, at TEXT NOT NULL, PRIMARY KEY (service, member, key));
CREATE TABLE IF NOT EXISTS service_log_patterns (
  service TEXT NOT NULL, member TEXT NOT NULL, pattern TEXT NOT NULL, level TEXT NOT NULL, logger TEXT, template TEXT NOT NULL,
  exception TEXT, first_at TEXT NOT NULL, last_at TEXT NOT NULL, count INTEGER NOT NULL, first_sample TEXT, last_sample TEXT,
  PRIMARY KEY (service, member, pattern));
CREATE INDEX IF NOT EXISTS service_log_patterns_at ON service_log_patterns (service, last_at);
CREATE TABLE IF NOT EXISTS service_log_counts (
  service TEXT NOT NULL, member TEXT NOT NULL, pattern TEXT NOT NULL, bucket TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (service, member, pattern, bucket));
CREATE INDEX IF NOT EXISTS service_log_counts_at ON service_log_counts (service, bucket);
CREATE TABLE IF NOT EXISTS service_graph_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, by TEXT NOT NULL, reason TEXT NOT NULL, graph TEXT, services TEXT NOT NULL,
  state TEXT NOT NULL, message TEXT NOT NULL, detail TEXT);
-- pages-rethink §10.2.4 step 2: the business model v2, a full body per service and revision (older ones kept as history);
-- service_trace_models (v1) is migrated into it as revision 1 and dropped.
CREATE TABLE IF NOT EXISTS flow_models (
  service TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, source TEXT NOT NULL,
  published_at TEXT NOT NULL, published_by TEXT NOT NULL, gate TEXT NOT NULL,
  PRIMARY KEY (service, revision));
-- A business (it may span services): what a person owns is here, the AI's model never overwrites it.
CREATE TABLE IF NOT EXISTS flows (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, name_by TEXT NOT NULL, status TEXT NOT NULL,
  summary TEXT NOT NULL, reason TEXT, risks TEXT NOT NULL DEFAULT '[]', pending TEXT,
  stuck_attention_s INTEGER, stuck_failing_s INTEGER, stuck_by TEXT, stuck_basis TEXT,
  created_at TEXT NOT NULL, confirmed_at TEXT, confirmed_by TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS flow_segments (
  flow TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE, seq INTEGER NOT NULL, service TEXT NOT NULL, segment TEXT NOT NULL,
  PRIMARY KEY (flow, seq));
CREATE INDEX IF NOT EXISTS flow_segments_service ON flow_segments (service);
CREATE TABLE IF NOT EXISTS flow_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, flow TEXT, service TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL,
  kind TEXT NOT NULL, text TEXT NOT NULL, revision INTEGER, verdict TEXT);
CREATE INDEX IF NOT EXISTS flow_changes_flow ON flow_changes (flow, at);
-- §10.2.4 step 3: a business's anomalies (B3), opened and closed like service_alerts; ref: the component or group id.
CREATE TABLE IF NOT EXISTS flow_anomalies (
  id INTEGER PRIMARY KEY AUTOINCREMENT, flow TEXT NOT NULL, service TEXT NOT NULL, ref TEXT NOT NULL,
  anomaly TEXT NOT NULL, light TEXT NOT NULL, state TEXT NOT NULL,
  first_at TEXT NOT NULL, last_at TEXT NOT NULL, count INTEGER NOT NULL, detail TEXT NOT NULL, closed_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS flow_anomalies_open ON flow_anomalies (flow, service, ref, anomaly) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS flow_anomalies_at ON flow_anomalies (flow, first_at);
CREATE TABLE IF NOT EXISTS service_trace_sources (
  service TEXT NOT NULL, source TEXT NOT NULL, body TEXT NOT NULL, saved_at TEXT NOT NULL, saved_by TEXT NOT NULL, PRIMARY KEY (service, source));
CREATE TABLE IF NOT EXISTS service_cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT, service TEXT NOT NULL, kind TEXT NOT NULL, rule TEXT, alert_id INTEGER UNIQUE, state TEXT NOT NULL,
  requested_at TEXT NOT NULL, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS service_cases_service ON service_cases (service, rule, requested_at);
-- pages-rethink §10.2.4 step 4: the AI's analyses (record) and the to-dos (record, the gate, a person). service_cases is
-- no longer read or written (kept, not migrated: its rows belong to the removed cases feature).
CREATE TABLE IF NOT EXISTS service_analyses (
  id INTEGER PRIMARY KEY AUTOINCREMENT, service TEXT NOT NULL, run TEXT,
  trigger TEXT NOT NULL, state TEXT NOT NULL, session TEXT, requested_by TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT, machine_light TEXT NOT NULL, business_light TEXT NOT NULL,
  body TEXT, error TEXT);
CREATE INDEX IF NOT EXISTS service_analyses_service ON service_analyses (service, started_at);
CREATE TABLE IF NOT EXISTS service_todos (
  id TEXT PRIMARY KEY, service TEXT NOT NULL, flow TEXT, source TEXT NOT NULL, key TEXT NOT NULL,
  severity TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, action TEXT,
  state TEXT NOT NULL, analysis INTEGER, draft TEXT,
  created_at TEXT NOT NULL, created_by TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT, closed_by TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS service_todos_open ON service_todos (service, key) WHERE state = 'open';
-- S39 (business-registration §7.1): a business registers the groups it runs through. One row = one registered group
-- (with all its subgroups). owner is a business flw_… (role segment) or a shared module shm_… (role shared).
CREATE TABLE IF NOT EXISTS flow_registrations (
  owner TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('segment', 'shared')),
  service TEXT NOT NULL, group_id TEXT NOT NULL, group_name TEXT NOT NULL, group_path TEXT,
  slice TEXT NOT NULL DEFAULT '*', link TEXT,
  registered_by TEXT NOT NULL, registered_at TEXT NOT NULL,
  PRIMARY KEY (owner, service, group_id, slice));
CREATE UNIQUE INDEX IF NOT EXISTS flow_registrations_group ON flow_registrations (service, group_id, slice);
CREATE INDEX IF NOT EXISTS flow_registrations_service ON flow_registrations (service);
CREATE TABLE IF NOT EXISTS shared_modules (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS flow_handoffs (
  id TEXT PRIMARY KEY, flow TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  from_service TEXT NOT NULL, from_group TEXT NOT NULL, from_component TEXT NOT NULL, from_relationship TEXT,
  to_service TEXT, to_group TEXT, to_system TEXT,
  quote TEXT NOT NULL, declared_by TEXT NOT NULL, declared_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS flow_handoffs_flow ON flow_handoffs (flow);
-- S39 (§7.9): the registration page's draft: the groups, spoken hand-overs and name a person and the AI are putting
-- together before Register. Nothing here is a registration; a draft nobody touched for a day goes.
CREATE TABLE IF NOT EXISTS registration_drafts (
  id TEXT PRIMARY KEY, created_by TEXT NOT NULL, name TEXT,
  groups TEXT NOT NULL, handoffs TEXT NOT NULL, preview TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
-- S39 step 4 (§7.8 6): where the owner said a schedule's worker runs, when its name matches no registered group.
-- service and group_id NULL: not in NiFi. A draft keeps its own in registration_drafts.places (added below).
CREATE TABLE IF NOT EXISTS worker_places (
  flow TEXT NOT NULL REFERENCES flows(id) ON DELETE CASCADE,
  schedule TEXT NOT NULL, worker_name TEXT NOT NULL, service TEXT, group_id TEXT,
  quote TEXT NOT NULL, placed_by TEXT NOT NULL, placed_at TEXT NOT NULL,
  PRIMARY KEY (flow, schedule, worker_name));
CREATE TABLE IF NOT EXISTS nifi_certs (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, own_service TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS nifi_cert_versions (
  cert TEXT NOT NULL REFERENCES nifi_certs(id), version INTEGER NOT NULL, subject TEXT NOT NULL, san TEXT NOT NULL, issuer TEXT NOT NULL,
  not_before TEXT NOT NULL, not_after TEXT NOT NULL, eku TEXT, sha256 TEXT NOT NULL, keystore_type TEXT NOT NULL, truststore_type TEXT NOT NULL,
  trusted INTEGER NOT NULL, sealed TEXT NOT NULL, uploaded_at TEXT NOT NULL, uploaded_by TEXT NOT NULL, PRIMARY KEY (cert, version));
CREATE TABLE IF NOT EXISTS service_cert_bindings (
  service TEXT PRIMARY KEY, cert TEXT NOT NULL, version INTEGER NOT NULL, bound_at TEXT NOT NULL, bound_by TEXT NOT NULL,
  FOREIGN KEY (cert, version) REFERENCES nifi_cert_versions(cert, version));
CREATE TABLE IF NOT EXISTS service_cert_own (service TEXT PRIMARY KEY, sha256 TEXT, marked_at TEXT NOT NULL);
`;

/**
 * rc.20: every column holding a managed service's id ([table, column]); a removed service registered again moves its rows
 * to its archive id by this list (archiveRemovedService). A new table with such a column belongs here: a test checks the
 * schema against it (artifacts.service is an app's compose service, not this).
 */
export const SERVICE_ID_COLUMNS: readonly (readonly [string, string])[] = [
  ["service_standalones", "id"], ["service_clusters", "id"], ["service_nodes", "cluster"],
  ["service_configs", "service"], ["service_config_drafts", "service"], ["service_member_files", "service"],
  ["service_changes", "service"], ["service_samples", "service"], ["service_rollups", "service"],
  ["service_flow_counts", "service"], ["service_topology", "service"], ["service_bulletins", "service"],
  ["service_certs", "service"], ["service_alerts", "service"], ["service_events", "service"], ["service_facts", "service"],
  ["service_log_patterns", "service"], ["service_log_counts", "service"], ["flow_models", "service"],
  ["flow_segments", "service"], ["flow_changes", "service"], ["flow_anomalies", "service"], ["service_trace_sources", "service"],
  ["service_cases", "service"], ["service_analyses", "service"], ["service_todos", "service"], ["flow_registrations", "service"],
  ["flow_handoffs", "from_service"], ["flow_handoffs", "to_service"], ["worker_places", "service"], ["nifi_certs", "own_service"],
  ["service_cert_bindings", "service"], ["service_cert_own", "service"],
];

/** queued: waiting for the host's executor to claim it; the rest are the executor's states. */
export type JobState = "queued" | "running" | "succeeded" | "failed" | "rolled-back" | "refused";
export const FINAL_STATES: JobState[] = ["succeeded", "failed", "rolled-back", "refused"];

/** S18: the executors a host may run: deploy (builds, compose, env; needs Docker) and service (managed services such as NiFi). */
export type ExecutorKind = "deploy" | "service";
export const EXECUTOR_KINDS: readonly ExecutorKind[] = ["deploy", "service"];

export interface ExecutorStatus {
  state: JobState;
  step?: string;
  steps: { name: string; state: string; at: string; message?: string }[];
  result: { digests?: Record<string, string>; commit?: string; image?: string; digest?: string; builds?: Record<string, { version: string; commit: string }>; build?: Record<string, unknown>; backups?: string[]; env?: { exists: boolean; sha256?: string; bytes?: number }; restarted?: string[] };
  message?: string;
  startedAt?: string;
  finishedAt?: string;
}

/** One version of an app's env file (§7.2): plain values as {v}, secrets sealed as {s}. */
export type StoredEnv = Record<string, { v: string } | { s: string }>;
export interface EnvRevision {
  app: string;
  revision: number;
  /** edit: saved on the page; import: read from the server; revert: a copy of an earlier revision. */
  source: "edit" | "import" | "revert";
  changes: { key: string; change: "added" | "removed" | "changed"; secret: boolean }[];
  savedAt: string;
  savedBy: string;
  via: string;
  note: string | null;
  /** When this revision was last written to the server (an import is, by definition). */
  appliedAt: string | null;
  appliedJob: string | null;
}

/** D38: one saved version of the environment settings; source import: environment.json read on first start. */
export interface EnvironmentRevision {
  revision: number;
  environment: Environment;
  /** Paths that changed against the revision before, e.g. apps.shop.version. */
  changes: string[];
  source: "import" | "edit";
  savedAt: string;
  savedBy: string;
  via: string;
  note: string | null;
}

export type JobKind = "build" | "deploy" | "env" | "env-read" | "executor-upgrade" | "deployer-upgrade";

/**
 * An immutable artifact (§6.1): app@version + component + digest. origin says how it first came here:
 * built by this Deployer, pulled by tag at a deploy, pinned to the digest UAT ran (promotion), or pinned to an earlier deploy.
 */
export interface Artifact {
  app: string;
  service: string;
  digest: string;
  version: string;
  /** The image repository, without tag or digest. */
  ref: string;
  origin: "build" | "pulled" | "uat" | "pinned";
  build: Record<string, unknown> | null;
  job: string;
  seenAt: string;
}

/** A successful deploy as the other Deployer sees it (§6.3): what ran, from when, until when. */
export interface DeployRecord { id: string; version: string; digests: Record<string, string>; deployedAt: string; replacedAt: string | null; envRevision: number | null; manifest?: string | null }

export interface Job {
  id: string;
  kind: JobKind;
  app: string;
  version: string;
  environment: string;
  state: JobState;
  requestedBy: string;
  via: string;
  requestedAt: string;
  finishedAt: string | null;
  fromVersion: string | null;
  /** app@appliesFrom#revision of the manifest the plan used. */
  manifest: string | null;
  /** The deploy whose digests this one restores ("go back to this version"). */
  pinFrom: string | null;
  request: Record<string, unknown>;
  status: ExecutorStatus | null;
  /** What the app reported after a deploy (§8.5 observation). */
  observation: unknown;
  message: string | null;
  /** A deploy's steps in dependsOn order (phase 5): the executor's part, then the Deployer's and people's. */
  rollout: Rollout | null;
  /** After a failed or rolled-back deploy: the Deploy Assistant's diagnosis (phase 6, D24). */
  diagnosis: Diagnosis | null;
}

type Row = Record<string, any>;

const toEnvRevision = (r: Row): EnvRevision => ({
  app: r.app, revision: r.revision, source: r.source, changes: JSON.parse(r.changes), savedAt: r.saved_at, savedBy: r.saved_by,
  via: r.via, note: r.note ?? null, appliedAt: r.applied_at ?? null, appliedJob: r.applied_job ?? null,
});

const parse = (s: string | null) => (s ? JSON.parse(s) : null);
const toKey = (r: Row): ApiKey => ({
  id: r.id, kind: r.kind, name: r.name, prefix: r.prefix, owner: r.owner, createdAt: r.created_at, expiresAt: r.expires_at,
  lastUsedAt: r.last_used_at ?? null, revokedAt: r.revoked_at ?? null,
});
const toJob = (r: Row): Job => ({
  id: r.id, kind: r.kind, app: r.app, version: r.version, environment: r.environment, state: r.state,
  requestedBy: r.requested_by, via: r.via, requestedAt: r.requested_at, finishedAt: r.finished_at ?? null,
  fromVersion: r.from_version ?? null, manifest: r.manifest ?? null, pinFrom: r.pin_from ?? null,
  request: JSON.parse(r.request), status: parse(r.status), observation: parse(r.observation), message: r.message ?? null,
  rollout: parse(r.rollout ?? null),
  diagnosis: parse(r.diagnosis ?? null),
});

export class Store {
  private db: DatabaseSync;
  private now: () => Date;

  constructor(file: string, now: () => Date = () => new Date()) {
    this.now = now;
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    // Phase 5 added the rollout column; a state database from before gets it here.
    // Columns added after phase 1; a state database from before gets them here.
    const columns = (this.db.prepare("PRAGMA table_info(jobs)").all() as Row[]).map((c) => c.name);
    for (const column of ["rollout", "diagnosis"]) if (!columns.includes(column)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${column} TEXT`);
    if (!(this.db.prepare("PRAGMA table_info(apps)").all() as Row[]).some((c) => c.name === "trial")) this.db.exec("ALTER TABLE apps ADD COLUMN trial TEXT");
    // S18: which executor of a host a token and a job belong to (NULL, as before: the deploy executor).
    for (const table of ["executor_tokens", "executor_jobs"]) {
      if (!(this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some((c) => c.name === "executor")) this.db.exec(`ALTER TABLE ${table} ADD COLUMN executor TEXT`);
    }
    // Service ops step 5: a takeover draft's AI review (step 4's tables had no such column).
    if (!(this.db.prepare("PRAGMA table_info(service_drafts)").all() as Row[]).some((c) => c.name === "review")) this.db.exec("ALTER TABLE service_drafts ADD COLUMN review TEXT");
    // The arguments an MCP command's request_id was used with (NULL for answers saved before 0.3.0-rc.12).
    if (!(this.db.prepare("PRAGMA table_info(mcp_requests)").all() as Row[]).some((c) => c.name === "args_sha256")) this.db.exec("ALTER TABLE mcp_requests ADD COLUMN args_sha256 TEXT");
    // An installation's conf directory when bootstrap.conf's conf.dir moves it (NULL, as before: <install_dir>/conf).
    for (const table of ["service_standalones", "service_nodes"]) {
      if (!(this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some((c) => c.name === "conf_dir")) this.db.exec(`ALTER TABLE ${table} ADD COLUMN conf_dir TEXT`);
    }
    // Phase 3 step 11: the limits a running NiFi has, to start it with again (§16.3).
    for (const table of ["service_standalones", "service_nodes"]) {
      if (!(this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some((c) => c.name === "start_limits")) this.db.exec(`ALTER TABLE ${table} ADD COLUMN start_limits TEXT`);
    }
    // Phase 2 step 2: each sample's flat numbers (the Metrics tab, the rollups), next to step 1's raw body.
    if (!(this.db.prepare("PRAGMA table_info(service_samples)").all() as Row[]).some((c) => c.name === "point")) this.db.exec("ALTER TABLE service_samples ADD COLUMN point TEXT");
    // S39 step 4 (§7.2): a shared module's entries and exits (the module's ports and split conditions), until the
    // publishing (step 5) writes them into the services' models.
    {
      const have = (this.db.prepare("PRAGMA table_info(shared_modules)").all() as Row[]).map((c) => c.name);
      for (const column of ["entries", "exits"]) if (!have.includes(column)) this.db.exec(`ALTER TABLE shared_modules ADD COLUMN ${column} TEXT`);
      const draftCols = (this.db.prepare("PRAGMA table_info(registration_drafts)").all() as Row[]).map((c) => c.name);
      if (!draftCols.includes("places")) this.db.exec("ALTER TABLE registration_drafts ADD COLUMN places TEXT");
      // S39 step 6 (§7.9): a draft of changes to a registered business (its id); NULL for a new business.
      if (!draftCols.includes("flow")) this.db.exec("ALTER TABLE registration_drafts ADD COLUMN flow TEXT");
      // §7.9 (owner 2026-11-29): what the assistant understood of the draft (story, claims to confirm, a name); NULL until it wrote one.
      if (!draftCols.includes("analysis")) this.db.exec("ALTER TABLE registration_drafts ADD COLUMN analysis TEXT");
      // §7.9 (owner 2026-11-30): the person's description of the business, read by the assistant first; NULL when none.
      if (!draftCols.includes("description")) this.db.exec("ALTER TABLE registration_drafts ADD COLUMN description TEXT");
      // S39 step 5 (§7.7 8): the rows one registration action writes over several services share an op.
      if (!(this.db.prepare("PRAGMA table_info(flow_changes)").all() as Row[]).some((c) => c.name === "op")) this.db.exec("ALTER TABLE flow_changes ADD COLUMN op TEXT");
    }
    // S37 step 4: a bulletin's component and process group (the investigation page's links into NiFi).
    {
      const have = (this.db.prepare("PRAGMA table_info(service_bulletins)").all() as Row[]).map((c) => c.name);
      for (const column of ["source_id", "group_id"]) if (!have.includes(column)) this.db.exec(`ALTER TABLE service_bulletins ADD COLUMN ${column} TEXT`);
    }
    // Phase 2 step 6: the nginx address operations put a service behind (Studio's nifi-ops graph) and its last check.
    for (const table of ["service_standalones", "service_clusters"]) {
      const have = (this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((c) => c.name);
      for (const column of ["nginx_url", "nginx_check"]) if (!have.includes(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    }
    // Phase 3 step 2: the revision an edit started from, its findings and its AI review (revisions before them: NULL).
    {
      const have = (this.db.prepare("PRAGMA table_info(service_configs)").all() as Row[]).map((c) => c.name);
      for (const [column, type] of [["base", "INTEGER"], ["findings", "TEXT"], ["review", "TEXT"]]) if (!have.includes(column)) this.db.exec(`ALTER TABLE service_configs ADD COLUMN ${column} ${type}`);
    }
    // Phase 3 step 4: what each member's files should be, for services taken over before it was kept: their revision 1.
    for (const r of this.db.prepare("SELECT * FROM service_configs c WHERE revision = 1 AND NOT EXISTS (SELECT 1 FROM service_member_files f WHERE f.service = c.service)").all() as Row[]) {
      this.insertMemberFiles(r.service, JSON.parse(r.body), 1, r.saved_at);
    }
    // Phase 2 step 3: services registered before the timeline get their takeover and imported configurations on it.
    this.db.exec(`INSERT INTO service_events (service, member, at, kind, detail)
      SELECT id, NULL, created_at, 'taken-over', json_object('text', 'Taken over' || CASE WHEN draft IS NULL THEN '' ELSE ' from draft ' || draft END, 'by', created_by)
      FROM (SELECT id, created_at, draft, created_by FROM service_standalones UNION ALL SELECT id, created_at, draft, created_by FROM service_clusters) r
      WHERE NOT EXISTS (SELECT 1 FROM service_events e WHERE e.service = r.id AND e.kind = 'taken-over')`);
    this.db.exec(`INSERT INTO service_events (service, member, at, kind, detail)
      SELECT service, NULL, saved_at, 'config-imported', json_object('text', 'Configuration revision ' || revision || ' imported from the hosts', 'by', saved_by, 'revision', revision)
      FROM service_configs c WHERE source = 'import'
      AND NOT EXISTS (SELECT 1 FROM service_events e WHERE e.service = c.service AND e.kind = 'config-imported' AND json_extract(e.detail, '$.revision') = c.revision)`);
    // §10.2.4 step 1 added the counts; §10.3: the FlowFiles moved inside a group.
    if (!(this.db.prepare("PRAGMA table_info(service_flow_counts)").all() as Row[]).some((c) => c.name === "transferred")) this.db.exec("ALTER TABLE service_flow_counts ADD COLUMN transferred INTEGER NOT NULL DEFAULT 0");
    // ⑰: the canvas' fingerprint (flowcounts.topologyFingerprint) when the revision was published; older rows have none.
    if (!(this.db.prepare("PRAGMA table_info(flow_models)").all() as Row[]).some((c) => c.name === "topology_fp")) this.db.exec("ALTER TABLE flow_models ADD COLUMN topology_fp TEXT");
    this.migrateTraceModels();
  }

  /** §10.2.4 step 2: each v1 model (service_trace_models) becomes flow_models revision 1 (source migrated), every
   *  business a proposed business of its own; then the v1 table goes. */
  private migrateTraceModels() {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'service_trace_models'").get()) return;
    this.inTransaction(() => {
      for (const r of this.db.prepare("SELECT * FROM service_trace_models ORDER BY service").all() as Row[]) {
        if (this.db.prepare("SELECT 1 FROM flow_models WHERE service = ?").get(r.service)) continue;
        const { model, flows } = migrateV1(r.service, parse(r.body), () => newFlowId());
        this.db.prepare("INSERT INTO flow_models (service, revision, body, source, published_at, published_by, gate) VALUES (?, 1, ?, 'migrated', ?, ?, '[]')")
          .run(r.service, JSON.stringify(model), r.saved_at, r.saved_by);
        for (const f of flows) {
          this.db.prepare("INSERT INTO flows (id, name, name_by, status, summary, created_at, updated_at) VALUES (?, ?, 'ai', 'proposed', '', ?, ?)").run(f.id, f.name, r.saved_at, r.saved_at);
          this.db.prepare("INSERT INTO flow_segments (flow, seq, service, segment) VALUES (?, 0, ?, ?)").run(f.id, r.service, f.segment);
          this.db.prepare("INSERT INTO flow_changes (flow, service, at, by, kind, text, revision, verdict) VALUES (?, ?, ?, 'ai', 'found', ?, 1, NULL)")
            .run(f.id, r.service, this.stamp(), `从旧的业务模型迁移（业务 ${f.segment}），等 AI 补上所在的流程组、人确认。`);
        }
      }
      this.db.exec("DROP TABLE service_trace_models");
    });
  }

  close() { this.db.close(); }

  private stamp() { return this.now().toISOString(); }

  listApps(): RegisteredApp[] {
    const apps = this.db.prepare("SELECT * FROM apps WHERE removed_at IS NULL ORDER BY id").all() as Row[];
    return apps.map((a) => this.toApp(a));
  }

  app(id: string): RegisteredApp | undefined {
    const a = this.db.prepare("SELECT * FROM apps WHERE id = ? AND removed_at IS NULL").get(id) as Row | undefined;
    return a && this.toApp(a);
  }

  private toApp(a: Row): RegisteredApp {
    const rows = this.db.prepare("SELECT applies_from, revision, saved_at, saved_by, note FROM manifests WHERE app = ? ORDER BY saved_at DESC, revision DESC").all(a.id) as Row[];
    const manifests = rows.map((r) => ({ appliesFrom: r.applies_from, revision: r.revision, savedAt: r.saved_at, savedBy: r.saved_by, note: r.note ?? null }));
    return { id: a.id, name: a.name, repo: a.repo, addedAt: a.added_at, addedBy: a.added_by, manifests, trial: a.trial ?? null };
  }

  /** The current revision of each of an app's manifests, oldest appliesFrom first. */
  manifests(app: string): Manifest[] {
    const rows = this.db.prepare(`
      SELECT m.body FROM manifests m
      WHERE m.app = ? AND m.revision = (SELECT MAX(revision) FROM manifests x WHERE x.app = m.app AND x.applies_from = m.applies_from)`).all(app) as Row[];
    return rows.map((r) => JSON.parse(r.body) as Manifest).sort((a, b) => compareVersions(a.appliesFrom, b.appliesFrom));
  }

  /** Each manifest range's newest revision number, oldest appliesFrom first. */
  manifestSegments(app: string): { appliesFrom: string; revision: number }[] {
    const rows = this.db.prepare("SELECT applies_from, MAX(revision) AS revision FROM manifests WHERE app = ? GROUP BY applies_from").all(app) as Row[];
    return rows.map((r) => ({ appliesFrom: r.applies_from, revision: r.revision })).sort((a, b) => compareVersions(a.appliesFrom, b.appliesFrom));
  }

  manifestRevision(app: string, appliesFrom: string, revision: number): Manifest | undefined {
    const r = this.db.prepare("SELECT body FROM manifests WHERE app = ? AND applies_from = ? AND revision = ?").get(app, appliesFrom, revision) as Row | undefined;
    return r && JSON.parse(r.body);
  }

  /**
   * Validates and saves a manifest as a new revision. The first manifest registers the app (§4.4);
   * later ones must keep its release repo, which is what the registry whitelists.
   */
  saveManifest(value: unknown, actor: Actor, options: { name?: string; note?: string; base?: number | null; repoChange?: boolean } = {}): { app: string; appliesFrom: string; revision: number } {
    const errors = validateManifest(value);
    if (errors.length) throw new StoreError("manifest/invalid", "The manifest is not a valid deploy manifest v1.", errors);
    const manifest = value as Manifest;
    const existing = this.app(manifest.app);
    if (existing && existing.repo !== manifest.release!.repo && !options.repoChange) {
      throw new StoreError("manifest/repo-changed", `${manifest.app} is registered for ${existing.repo}; a manifest for ${manifest.release!.repo} needs a new registration.`);
    }
    const others = this.listApps().filter((a) => a.id !== manifest.app).flatMap((a) => this.manifests(a.id));
    const conflicts = crossAppConflicts([...others, manifest]);
    if (conflicts.length) throw new StoreError("manifest/conflict", "The manifest clashes with another registered app.", conflicts);

    const at = this.stamp();
    this.db.exec("BEGIN");
    try {
      if (!existing) {
        // A removed app comes back as a new registration; its manifest history stays.
        this.db.prepare(`INSERT INTO apps (id, name, repo, added_at, added_by) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET name = excluded.name, repo = excluded.repo, added_at = excluded.added_at,
            added_by = excluded.added_by, removed_at = NULL, removed_by = NULL`)
          .run(manifest.app, options.name ?? manifest.app, manifest.release!.repo, at, actor.id);
      } else if (options.name && options.name !== existing.name) {
        this.db.prepare("UPDATE apps SET name = ? WHERE id = ?").run(options.name, manifest.app);
      }
      const last = this.db.prepare("SELECT MAX(revision) AS r FROM manifests WHERE app = ? AND applies_from = ?").get(manifest.app, manifest.appliesFrom) as Row;
      // D38: a change names the revision it was made on; an older one would overwrite a change nobody saw.
      if (options.base !== undefined && (last.r ?? null) !== options.base) {
        throw new StoreError("manifest/stale", `${manifest.app} from ${manifest.appliesFrom} is at revision ${last.r ?? "none"}, not ${options.base ?? "none"}: read it again and make the change on that.`);
      }
      if (existing && existing.repo !== manifest.release!.repo) {
        this.db.prepare("UPDATE apps SET repo = ? WHERE id = ?").run(manifest.release!.repo, manifest.app);
        this.insertAudit(actor, "app.repo-change", manifest.app, { from: existing.repo, to: manifest.release!.repo });
      }
      const revision = (last.r ?? 0) + 1;
      this.db.prepare("INSERT INTO manifests (app, applies_from, revision, body, saved_at, saved_by, note) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(manifest.app, manifest.appliesFrom, revision, JSON.stringify(manifest), at, actor.id, options.note ?? null);
      this.insertAudit(actor, existing ? "manifest.save" : "app.register", `${manifest.app}@${manifest.appliesFrom}`, { revision });
      this.db.exec("COMMIT");
      return { app: manifest.app, appliesFrom: manifest.appliesFrom, revision };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** D38: the environment settings at a revision; the newest when none is given. */
  environmentRevision(revision?: number): EnvironmentRevision | undefined {
    const r = (revision === undefined
      ? this.db.prepare("SELECT * FROM environment_revisions ORDER BY revision DESC LIMIT 1").get()
      : this.db.prepare("SELECT * FROM environment_revisions WHERE revision = ?").get(revision)) as Row | undefined;
    return r && { revision: r.revision, environment: JSON.parse(r.body), changes: JSON.parse(r.changes), source: r.source, savedAt: r.saved_at, savedBy: r.saved_by, via: r.via, note: r.note ?? null };
  }

  environmentRevisions(): Omit<EnvironmentRevision, "environment">[] {
    return (this.db.prepare("SELECT revision, changes, source, saved_at, saved_by, via, note FROM environment_revisions ORDER BY revision DESC").all() as Row[])
      .map((r) => ({ revision: r.revision, changes: JSON.parse(r.changes), source: r.source, savedAt: r.saved_at, savedBy: r.saved_by, via: r.via, note: r.note ?? null }));
  }

  /** Saves a new revision of the environment settings. base: the revision the change was made on (null for the first);
   *  an older one is refused, so nobody overwrites a change they did not see. The caller checks it (validateEnvironment). */
  saveEnvironment(environment: Environment, base: number | null, actor: Actor, options: { note?: string; source?: "import" | "edit" } = {}): EnvironmentRevision {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const latest = this.environmentRevision();
      if ((latest?.revision ?? null) !== base) {
        throw new StoreError("environment/stale", latest ? `The environment settings are at revision ${latest.revision}, not ${base ?? "none"}: read them again and make the change on that.` : "There are no environment settings yet: save without a base.");
      }
      const revision = (latest?.revision ?? 0) + 1;
      const changes = latest ? changedPaths(latest.environment, environment) : ["(imported)"];
      const source = options.source ?? "edit";
      this.db.prepare("INSERT INTO environment_revisions (revision, body, changes, source, saved_at, saved_by, via, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(revision, JSON.stringify(environment), JSON.stringify(changes), source, this.stamp(), actor.id, actor.via, options.note ?? null);
      this.insertAudit(actor, source === "import" ? "environment.import" : "environment.save", `environment#${revision}`, { changes, ...(options.note ? { note: options.note } : {}) });
      this.db.exec("COMMIT");
      return this.environmentRevision(revision)!;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** D38 ⑤: PROD keeps UAT's manifest revisions under UAT's numbers. One already here must be the same, or PROD and UAT
   *  would deploy different manifests under one name. Registers the app on its first manifest. */
  mirrorManifest(manifest: Manifest, revision: number, actor: Actor, name?: string): "added" | "unchanged" {
    const kept = this.manifestRevision(manifest.app, manifest.appliesFrom, revision);
    if (kept) {
      if (JSON.stringify(kept) !== JSON.stringify(manifest)) throw new StoreError("manifest/uat-mismatch", `${manifest.app}@${manifest.appliesFrom}#${revision} here differs from UAT's: PROD's copy was changed here. Compare the two and take UAT's.`);
      return "unchanged";
    }
    const existing = this.app(manifest.app);
    const at = this.stamp();
    this.db.exec("BEGIN");
    try {
      if (!existing || existing.repo !== manifest.release?.repo) {
        this.db.prepare(`INSERT INTO apps (id, name, repo, added_at, added_by) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET repo = excluded.repo, removed_at = NULL, removed_by = NULL`)
          .run(manifest.app, name ?? existing?.name ?? manifest.app, manifest.release?.repo ?? "", at, actor.id);
      }
      this.db.prepare("INSERT INTO manifests (app, applies_from, revision, body, saved_at, saved_by, note) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(manifest.app, manifest.appliesFrom, revision, JSON.stringify(manifest), at, actor.id, "Taken from UAT");
      this.insertAudit(actor, existing ? "manifest.from-uat" : "app.register-from-uat", `${manifest.app}@${manifest.appliesFrom}`, { revision });
      this.db.exec("COMMIT");
      return "added";
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  removeApp(id: string, actor: Actor) {
    if (!this.app(id)) throw new StoreError("app/unknown", `${id} is not registered.`);
    this.db.prepare("UPDATE apps SET removed_at = ?, removed_by = ? WHERE id = ?").run(this.stamp(), actor.id, id);
    this.insertAudit(actor, "app.remove", id, null);
  }

  audit(actor: Actor, action: string, target: string, detail: unknown = null) { this.insertAudit(actor, action, target, detail); }

  private insertAudit(actor: Actor, action: string, target: string, detail: unknown) {
    this.db.prepare("INSERT INTO audit (at, actor, via, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)")
      .run(this.stamp(), actor.id, actor.via, action, target, detail === null ? null : JSON.stringify(detail));
  }

  listAudit(limit = 100, filter: { actor?: string; action?: string; target?: string; since?: string } = {}): AuditEntry[] {
    const rows = this.db.prepare(`SELECT * FROM audit WHERE (?1 IS NULL OR actor = ?1) AND (?2 IS NULL OR action LIKE ?2 || '%') AND (?3 IS NULL OR target LIKE ?3 || '%')
      AND (?4 IS NULL OR at >= ?4) ORDER BY id DESC LIMIT ?5`).all(filter.actor ?? null, filter.action ?? null, filter.target ?? null, filter.since ?? null, limit) as Row[];
    return rows.map((r) => ({ id: r.id, at: r.at, actor: r.actor, via: r.via, action: r.action, target: r.target, detail: r.detail ? JSON.parse(r.detail) : null }));
  }

  addJob(job: Pick<Job, "id" | "kind" | "app" | "version" | "environment" | "fromVersion" | "manifest" | "pinFrom" | "request">, actor: Actor) {
    this.db.prepare(`INSERT INTO jobs (id, kind, app, version, environment, state, requested_by, via, requested_at, from_version, manifest, pin_from, request)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`)
      .run(job.id, job.kind, job.app, job.version, job.environment, actor.id, actor.via, this.stamp(), job.fromVersion, job.manifest, job.pinFrom, JSON.stringify(job.request));
    this.insertAudit(actor, `${job.kind}.request`, `${job.app}@${job.version}`, { job: job.id, ...(job.pinFrom ? { pinFrom: job.pinFrom } : {}) });
  }

  /** Records what the executor reports; returns true when the job just reached a final state. */
  updateJob(id: string, status: ExecutorStatus): boolean {
    const before = this.job(id);
    if (!before || FINAL_STATES.includes(before.state)) return false;
    const final = FINAL_STATES.includes(status.state);
    this.db.prepare("UPDATE jobs SET state = ?, status = ?, message = ?, finished_at = ? WHERE id = ?")
      .run(status.state, JSON.stringify(status), status.message ?? null, final ? status.finishedAt ?? this.stamp() : null, id);
    if (final) this.insertAudit({ id: "executor", via: "cli" }, `${before.kind}.${status.state}`, `${before.app}@${before.version}`, { job: id, message: status.message ?? null });
    return final;
  }

  setRollout(id: string, rollout: Rollout, state?: "running") {
    this.db.prepare(`UPDATE jobs SET rollout = ?${state ? ", state = 'running'" : ""} WHERE id = ?`).run(JSON.stringify(rollout), id);
  }

  /** Ends a job the Deployer itself finished (its own steps after the executor's part, or a deploy with no executor part). */
  finishJob(id: string, state: "succeeded" | "failed", message: string, status: ExecutorStatus): boolean {
    const before = this.job(id);
    if (!before || FINAL_STATES.includes(before.state)) return false;
    const at = this.stamp();
    this.db.prepare("UPDATE jobs SET state = ?, status = ?, message = ?, finished_at = ? WHERE id = ?")
      .run(state, JSON.stringify({ ...status, state, message, finishedAt: at }), message, at, id);
    this.insertAudit({ id: "deployer", via: "cli" }, `${before.kind}.${state}`, `${before.app}@${before.version}`, { job: id, message });
    return true;
  }

  componentState(app: string, component: string): { get<T>(key: string): T | undefined; set(key: string, value: unknown): void } {
    return {
      get: <T>(key: string) => {
        const r = this.db.prepare("SELECT value FROM component_state WHERE app = ? AND component = ? AND key = ?").get(app, component, key) as Row | undefined;
        return r ? (JSON.parse(r.value) as T) : undefined;
      },
      set: (key: string, value: unknown) => {
        this.db.prepare(`INSERT INTO component_state (app, component, key, value, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (app, component, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(app, component, key, JSON.stringify(value), this.stamp());
      },
    };
  }

  addKey(k: Omit<ApiKey, "createdAt" | "lastUsedAt" | "revokedAt"> & { sha256: string }, actor: Actor): ApiKey {
    this.db.prepare("INSERT INTO api_keys (id, kind, name, prefix, sha256, owner, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(k.id, k.kind, k.name, k.prefix, k.sha256, k.owner, this.stamp(), k.expiresAt);
    this.insertAudit(actor, "key.create", k.id, { kind: k.kind, name: k.name, prefix: k.prefix, expiresAt: k.expiresAt });
    return this.listKeys().find((x) => x.id === k.id)!;
  }

  listKeys(): ApiKey[] {
    return (this.db.prepare("SELECT * FROM api_keys ORDER BY created_at DESC").all() as Row[]).map(toKey);
  }

  keyBySha(sha: string): ApiKey | undefined {
    const r = this.db.prepare("SELECT * FROM api_keys WHERE sha256 = ?").get(sha) as Row | undefined;
    return r && toKey(r);
  }

  touchKey(id: string) { this.db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(this.stamp(), id); }

  revokeKey(id: string, actor: Actor) {
    this.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(this.stamp(), id);
    this.insertAudit(actor, "key.revoke", id, null);
  }

  /** An MCP command's answer by request_id, so a retry does not do it twice (§10.4). */
  mcpAnswer(keyId: string, requestId: string): { tool: string; argsSha256: string | null; response: unknown } | undefined {
    const r = this.db.prepare("SELECT tool, args_sha256, response FROM mcp_requests WHERE key_id = ? AND request_id = ?").get(keyId, requestId) as Row | undefined;
    return r && { tool: r.tool, argsSha256: r.args_sha256 ?? null, response: JSON.parse(r.response) };
  }

  saveMcpAnswer(keyId: string, requestId: string, tool: string, argsSha256: string, response: unknown) {
    this.db.prepare("INSERT OR IGNORE INTO mcp_requests (key_id, request_id, tool, args_sha256, response, at) VALUES (?, ?, ?, ?, ?, ?)").run(keyId, requestId, tool, argsSha256, JSON.stringify(response), this.stamp());
  }

  setDiagnosis(id: string, diagnosis: Diagnosis) {
    this.db.prepare("UPDATE jobs SET diagnosis = ? WHERE id = ?").run(JSON.stringify(diagnosis), id);
  }

  runningDiagnoses(): { job: string; diagnosis: Diagnosis }[] {
    return (this.db.prepare("SELECT id, diagnosis FROM jobs WHERE diagnosis LIKE '%\"state\":\"running\"%'").all() as Row[]).map((r) => ({ job: r.id, diagnosis: JSON.parse(r.diagnosis) }));
  }

  /** Marks an app as in trial from an assessment, or (null) registered for good. */
  setTrial(app: string, assessment: string | null, actor: Actor) {
    this.db.prepare("UPDATE apps SET trial = ? WHERE id = ?").run(assessment, app);
    this.insertAudit(actor, assessment ? "app.trial" : "app.register-trial", app, assessment ? { assessment } : null);
  }

  // Assessments (§10.5, phase 7): the record, its draft, facts, report and progress live in one JSON body.
  saveAssessment<T extends { id: string; kind: string; repo: string; app: string | null; version: string | null; state: string; requestedBy: string; createdAt: string }>(a: T): T {
    const at = this.stamp();
    this.db.prepare(`INSERT INTO assessments (id, kind, repo, app, version, state, requested_by, created_at, updated_at, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET app = excluded.app, version = excluded.version, state = excluded.state, updated_at = excluded.updated_at, body = excluded.body`)
      .run(a.id, a.kind, a.repo, a.app, a.version, a.state, a.requestedBy, a.createdAt, at, JSON.stringify({ ...a, updatedAt: at }));
    return { ...a, updatedAt: at };
  }

  assessment<T>(id: string): T | undefined {
    const r = this.db.prepare("SELECT body FROM assessments WHERE id = ?").get(id) as Row | undefined;
    return r ? (JSON.parse(r.body) as T) : undefined;
  }

  listAssessments<T>(limit = 100): T[] {
    return (this.db.prepare("SELECT body FROM assessments ORDER BY created_at DESC LIMIT ?").all(limit) as Row[]).map((r) => JSON.parse(r.body) as T);
  }

  // Drift (phase 8): what differs now, since when.
  listDrift(): DriftItem[] {
    return (this.db.prepare("SELECT * FROM drift ORDER BY first_seen").all() as Row[]).map((r) => ({ key: r.key, app: r.app, kind: r.kind, detail: r.detail, firstSeen: r.first_seen, lastSeen: r.last_seen }));
  }
  saveDrift(d: Pick<DriftItem, "key" | "app" | "kind" | "detail">) {
    const at = this.stamp();
    this.db.prepare("INSERT INTO drift (key, app, kind, detail, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET detail = excluded.detail, last_seen = excluded.last_seen").run(d.key, d.app, d.kind, d.detail, at, at);
  }
  resolveDrift(key: string) { this.db.prepare("DELETE FROM drift WHERE key = ?").run(key); }

  // Daily briefs (phase 8): one per day.
  saveBrief(date: string, brief: unknown) { this.db.prepare("INSERT INTO briefs (date, body) VALUES (?, ?) ON CONFLICT (date) DO UPDATE SET body = excluded.body").run(date, JSON.stringify(brief)); }
  latestBrief<T>(): T | undefined {
    const r = this.db.prepare("SELECT body FROM briefs ORDER BY date DESC LIMIT 1").get() as Row | undefined;
    return r ? (JSON.parse(r.body) as T) : undefined;
  }

  setObservation(id: string, observation: unknown) {
    this.db.prepare("UPDATE jobs SET observation = ? WHERE id = ?").run(JSON.stringify(observation), id);
  }

  job(id: string): Job | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as Row | undefined;
    return r && toJob(r);
  }

  listJobs(filter: { app?: string; kind?: string; limit?: number } = {}): Job[] {
    const rows = this.db.prepare(`SELECT * FROM jobs WHERE (?1 IS NULL OR app = ?1) AND (?2 IS NULL OR kind = ?2) ORDER BY requested_at DESC, rowid DESC LIMIT ?3`)
      .all(filter.app ?? null, filter.kind ?? null, filter.limit ?? 50) as Row[];
    return rows.map(toJob);
  }

  activeJobs(): Job[] {
    return (this.db.prepare("SELECT * FROM jobs WHERE state IN ('queued', 'running') ORDER BY requested_at").all() as Row[]).map(toJob);
  }

  /** The version the last successful deploy put in place; a rolled-back deploy left the one before running. */
  deployedVersion(app: string): Job | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE app = ? AND kind = 'deploy' AND state = 'succeeded' ORDER BY finished_at DESC, rowid DESC LIMIT 1").get(app) as Row | undefined;
    return r && toJob(r);
  }

  successfulBuild(app: string, version: string): Job | undefined {
    const r = this.db.prepare("SELECT * FROM jobs WHERE app = ? AND version = ? AND kind = 'build' AND state = 'succeeded' ORDER BY finished_at DESC LIMIT 1").get(app, version) as Row | undefined;
    return r && toJob(r);
  }

  envRevisions(app: string): EnvRevision[] {
    return (this.db.prepare("SELECT * FROM env_revisions WHERE app = ? ORDER BY revision DESC").all(app) as Row[]).map(toEnvRevision);
  }

  envRevision(app: string, revision?: number): { meta: EnvRevision; values: StoredEnv } | undefined {
    const r = (revision === undefined
      ? this.db.prepare("SELECT * FROM env_revisions WHERE app = ? ORDER BY revision DESC LIMIT 1").get(app)
      : this.db.prepare("SELECT * FROM env_revisions WHERE app = ? AND revision = ?").get(app, revision)) as Row | undefined;
    return r && { meta: toEnvRevision(r), values: JSON.parse(r.body) };
  }

  /** The revision now on the server: the one most recently written there or imported from there. */
  appliedEnv(app: string): { meta: EnvRevision; values: StoredEnv } | undefined {
    const r = this.db.prepare("SELECT revision FROM env_revisions WHERE app = ? AND applied_at IS NOT NULL ORDER BY applied_at DESC, revision DESC LIMIT 1").get(app) as Row | undefined;
    return r ? this.envRevision(app, r.revision) : undefined;
  }

  saveEnv(app: string, values: StoredEnv, changes: EnvRevision["changes"], source: EnvRevision["source"], actor: Actor, options: { note?: string; appliedJob?: string; detail?: Record<string, unknown> } = {}): number {
    const at = this.stamp();
    this.db.exec("BEGIN");
    try {
      const last = this.db.prepare("SELECT MAX(revision) AS r FROM env_revisions WHERE app = ?").get(app) as Row;
      const revision = (last.r ?? 0) + 1;
      this.db.prepare(`INSERT INTO env_revisions (app, revision, body, changes, source, saved_at, saved_by, via, note, applied_at, applied_job)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(app, revision, JSON.stringify(values), JSON.stringify(changes), source, at, actor.id, actor.via, options.note ?? null,
          options.appliedJob ? at : null, options.appliedJob ?? null);
      // Secrets appear by name only (§7.2: "changed"), as in the revision's own change list.
      this.insertAudit(actor, `env.${source}`, `${app}#${revision}`, { changes, ...options.detail });
      this.db.exec("COMMIT");
      return revision;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  markEnvApplied(app: string, revision: number, job: string) {
    this.db.prepare("UPDATE env_revisions SET applied_at = ?, applied_job = ? WHERE app = ? AND revision = ?").run(this.stamp(), job, app, revision);
  }

  /** Records an artifact the first time it is seen; later sightings keep the first origin. */
  recordArtifact(a: Omit<Artifact, "seenAt">) {
    this.db.prepare(`INSERT INTO artifacts (app, service, digest, version, ref, origin, build, job, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (app, service, digest) DO UPDATE SET build = COALESCE(artifacts.build, excluded.build)`)
      .run(a.app, a.service, a.digest, a.version, a.ref, a.origin, a.build ? JSON.stringify(a.build) : null, a.job, this.stamp());
  }

  artifacts(app?: string, limit = 200): Artifact[] {
    const rows = this.db.prepare("SELECT * FROM artifacts WHERE (?1 IS NULL OR app = ?1) ORDER BY seen_at DESC, rowid DESC LIMIT ?2").all(app ?? null, limit) as Row[];
    return rows.map((r) => ({ app: r.app, service: r.service, digest: r.digest, version: r.version, ref: r.ref, origin: r.origin, build: parse(r.build), job: r.job, seenAt: r.seen_at }));
  }

  /** Successful deploys of an app, newest first, each with when the next successful deploy replaced it. */
  deployRecords(app: string, version?: string): DeployRecord[] {
    const rows = (this.db.prepare("SELECT * FROM jobs WHERE app = ? AND kind = 'deploy' AND state = 'succeeded' ORDER BY finished_at, rowid").all(app) as Row[]).map(toJob);
    const records = rows.map((j, i) => ({
      id: j.id, version: j.version, digests: j.status?.result.digests ?? {}, deployedAt: j.finishedAt!, replacedAt: rows[i + 1]?.finishedAt ?? null,
      envRevision: typeof j.request.envRevision === "number" ? j.request.envRevision : null,
      // D38 ⑤: PROD deploys with the manifest revision UAT deployed with.
      manifest: j.manifest,
    }));
    return records.filter((r) => !version || r.version === version).reverse();
  }

  addEmergencySession(tokenSha256: string, csrf: string, ttlMs: number) {
    this.db.prepare("DELETE FROM emergency_sessions WHERE expires_at < ?").run(this.now().getTime());
    this.db.prepare("INSERT INTO emergency_sessions (token_sha256, csrf, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(tokenSha256, csrf, this.stamp(), this.now().getTime() + ttlMs);
  }

  emergencySession(tokenSha256: string): { csrf: string } | undefined {
    const r = this.db.prepare("SELECT csrf FROM emergency_sessions WHERE token_sha256 = ? AND expires_at >= ?").get(tokenSha256, this.now().getTime()) as Row | undefined;
    return r && { csrf: r.csrf };
  }

  endEmergencySession(tokenSha256: string) {
    this.db.prepare("DELETE FROM emergency_sessions WHERE token_sha256 = ?").run(tokenSha256);
  }

  // D35: executors on each host reach the Deployer over HTTPS; their jobs, heartbeats and host state live here.
  // S18: a host may run a deploy executor and a service executor, each with its own tokens, heartbeat and jobs.
  // The deploy executor's rows keep executor NULL (as before S18) and its heartbeat stays in executor_hosts.

  addExecutorToken(host: string, sha256: string, prefix: string, actor: Actor, executor: ExecutorKind = "deploy") {
    this.db.prepare("INSERT INTO executor_tokens (sha256, host, prefix, created_at, created_by, executor) VALUES (?, ?, ?, ?, ?, ?)").run(sha256, host, prefix, this.stamp(), actor.id, executor === "deploy" ? null : executor);
    this.audit(actor, "host.token-created", host, { prefix, executor });
  }

  /** Revokes the host's tokens: one executor's, or (none named) every executor's. */
  revokeExecutorTokens(host: string, actor: Actor, executor?: ExecutorKind): number {
    const n = Number(this.db.prepare("UPDATE executor_tokens SET revoked_at = ?1 WHERE host = ?2 AND revoked_at IS NULL AND (?3 IS NULL OR COALESCE(executor, 'deploy') = ?3)").run(this.stamp(), host, executor ?? null).changes);
    this.audit(actor, "host.token-revoked", host, { tokens: n, ...(executor ? { executor } : {}) });
    return n;
  }

  /** The host a live executor token belongs to, and which of its executors. */
  executorOf(sha256: string): { host: string; executor: ExecutorKind } | undefined {
    const r = this.db.prepare("SELECT host, executor FROM executor_tokens WHERE sha256 = ? AND revoked_at IS NULL").get(sha256) as Row | undefined;
    return r && { host: r.host, executor: (r.executor ?? "deploy") as ExecutorKind };
  }

  /** The host a live executor token belongs to. */
  executorHost(sha256: string): string | undefined {
    return this.executorOf(sha256)?.host;
  }

  executorTokens(): { host: string; executor: ExecutorKind; prefix: string; createdAt: string; createdBy: string; revokedAt: string | null }[] {
    return (this.db.prepare("SELECT * FROM executor_tokens ORDER BY created_at").all() as Row[]).map((r) => ({ host: r.host, executor: (r.executor ?? "deploy") as ExecutorKind, prefix: r.prefix, createdAt: r.created_at, createdBy: r.created_by, revokedAt: r.revoked_at ?? null }));
  }

  queueExecutorJob(id: string, host: string, request: Record<string, unknown>, content?: string, executor: ExecutorKind = "deploy") {
    this.db.prepare("INSERT INTO executor_jobs (id, host, request, content, queued_at, executor) VALUES (?, ?, ?, ?, ?, ?)").run(id, host, JSON.stringify(request), content ?? null, this.stamp(), executor === "deploy" ? null : executor);
  }

  /** Claims the oldest job queued for one executor of a host (only: of these job kinds); an env job's content leaves the queue with it. */
  claimExecutorJob(host: string, executor: ExecutorKind = "deploy", only?: string[]): Record<string, unknown> | undefined {
    const r = this.db.prepare(`SELECT id, request, content FROM executor_jobs WHERE host = ? AND COALESCE(executor, 'deploy') = ? AND picked_at IS NULL${only ? " AND json_extract(request, '$.kind') IN (SELECT value FROM json_each(?))" : ""} ORDER BY queued_at, rowid LIMIT 1`)
      .get(host, executor, ...(only ? [JSON.stringify(only)] : [])) as Row | undefined;
    if (!r) return undefined;
    this.takeQueuedExecutorJob(r.id);
    const request = JSON.parse(r.request) as Record<string, unknown>;
    return r.content === null ? request : { ...request, content: r.content };
  }

  /** A job leaves the queue, and its content with it. */
  takeQueuedExecutorJob(id: string) {
    this.db.prepare("UPDATE executor_jobs SET picked_at = ?, content = NULL WHERE id = ?").run(this.stamp(), id);
  }

  /** The jobs still queued whose request says when they expire. */
  queuedExecutorJobsWithExpiry(): { id: string; expiresAt: unknown }[] {
    return (this.db.prepare("SELECT id, json_extract(request, '$.expiresAt') AS expires_at FROM executor_jobs WHERE picked_at IS NULL AND json_extract(request, '$.expiresAt') IS NOT NULL").all() as Row[])
      .map((r) => ({ id: r.id, expiresAt: r.expires_at }));
  }

  executorJob(id: string): { host: string; executor: ExecutorKind; request: Record<string, unknown>; pickedAt: string | null; status: ExecutorStatus | null; log: string } | undefined {
    const r = this.db.prepare("SELECT host, executor, request, picked_at, status, log FROM executor_jobs WHERE id = ?").get(id) as Row | undefined;
    return r && { host: r.host, executor: (r.executor ?? "deploy") as ExecutorKind, request: JSON.parse(r.request), pickedAt: r.picked_at ?? null, status: parse(r.status), log: r.log };
  }

  executorJobs(host?: string): { id: string; host: string; pickedAt: string | null }[] {
    return (this.db.prepare("SELECT id, host, picked_at FROM executor_jobs WHERE (?1 IS NULL OR host = ?1) ORDER BY queued_at, rowid").all(host ?? null) as Row[]).map((r) => ({ id: r.id, host: r.host, pickedAt: r.picked_at ?? null }));
  }

  /** The newest job of one kind queued for one executor of a host (job ids start with their kind, newJobId). */
  latestExecutorJob(host: string, executor: ExecutorKind, kind: string, succeeded = false): string | undefined {
    const r = this.db.prepare(`SELECT id FROM executor_jobs WHERE host = ? AND COALESCE(executor, 'deploy') = ? AND substr(id, 1, ?) = ?${succeeded ? " AND json_extract(status, '$.state') = 'succeeded'" : ""} ORDER BY queued_at DESC, rowid DESC LIMIT 1`)
      .get(host, executor, kind.length + 1, `${kind}-`) as Row | undefined;
    return r?.id;
  }

  setExecutorStatus(id: string, status: ExecutorStatus) {
    this.db.prepare("UPDATE executor_jobs SET status = ? WHERE id = ?").run(JSON.stringify(status), id);
  }

  /** Appends to a job's log, keeping its last 2 MB. */
  appendExecutorLog(id: string, text: string) {
    this.db.prepare("UPDATE executor_jobs SET log = substr(log || ?, -2097152) WHERE id = ?").run(text, id);
  }

  setExecutorEnvContent(id: string, content: string) {
    this.db.prepare("UPDATE executor_jobs SET env_content = ?, env_content_at = ? WHERE id = ?").run(content, this.stamp(), id);
  }

  /** An env-read copy is for the import within seconds: it is handed over once, and dropped after 10 minutes anyway. */
  takeExecutorEnvContent(id: string): string | undefined {
    this.dropOldExecutorContent();
    const r = this.db.prepare("SELECT env_content FROM executor_jobs WHERE id = ?").get(id) as Row | undefined;
    if (r?.env_content == null) return undefined;
    this.db.prepare("UPDATE executor_jobs SET env_content = NULL WHERE id = ?").run(id);
    return r.env_content;
  }

  /** Also once a minute: a read that came after its reader gave up is never taken. */
  dropOldExecutorContent() {
    this.db.prepare("UPDATE executor_jobs SET env_content = NULL WHERE env_content_at < ?").run(new Date(this.now().getTime() - 600_000).toISOString());
  }

  setHeartbeat(host: string, heartbeat: unknown, executor: ExecutorKind = "deploy") {
    if (executor !== "deploy") {
      this.db.prepare("INSERT INTO executor_beats (host, executor, heartbeat, beat_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (host, executor) DO UPDATE SET heartbeat = ?3, beat_at = ?4").run(host, executor, JSON.stringify(heartbeat), this.stamp());
      return;
    }
    this.db.prepare("INSERT INTO executor_hosts (host, heartbeat, beat_at) VALUES (?1, ?2, ?3) ON CONFLICT (host) DO UPDATE SET heartbeat = ?2, beat_at = ?3").run(host, JSON.stringify(heartbeat), this.stamp());
  }

  setHostState(host: string, containers: unknown[], files: Record<string, string>) {
    this.db.prepare("INSERT INTO executor_hosts (host, containers, files, state_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (host) DO UPDATE SET containers = ?2, files = ?3, state_at = ?4").run(host, JSON.stringify(containers), JSON.stringify(files), this.stamp());
  }

  /** The last heartbeat of a host's service executor (S18); the deploy executor's is in executorHosts(). */
  executorBeat(host: string, executor: ExecutorKind): { heartbeat: unknown; beatAt: string } | undefined {
    const r = this.db.prepare("SELECT heartbeat, beat_at FROM executor_beats WHERE host = ? AND executor = ?").get(host, executor) as Row | undefined;
    return r && { heartbeat: parse(r.heartbeat), beatAt: r.beat_at };
  }

  executorHosts(): { host: string; heartbeat: unknown; beatAt: string | null; containers: unknown[] | null; files: Record<string, string> | null; stateAt: string | null }[] {
    return (this.db.prepare("SELECT * FROM executor_hosts ORDER BY host").all() as Row[]).map((r) => ({ host: r.host, heartbeat: parse(r.heartbeat), beatAt: r.beat_at ?? null, containers: parse(r.containers), files: parse(r.files), stateAt: r.state_at ?? null }));
  }

  // D36: environment-wide settings an administrator keeps on the page (the internal CA certificate).

  setting(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as Row | undefined)?.value;
  }

  settingMeta(key: string): { updatedAt: string; updatedBy: string } | undefined {
    const r = this.db.prepare("SELECT updated_at, updated_by FROM settings WHERE key = ?").get(key) as Row | undefined;
    return r ? { updatedAt: r.updated_at, updatedBy: r.updated_by } : undefined;
  }

  setSetting(key: string, value: string | null, actor: Actor) {
    if (value === null) this.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
    else this.db.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?3, updated_by = ?4").run(key, value, this.stamp(), actor.id);
    this.audit(actor, "setting.changed", key, { cleared: value === null });
  }

  // D36: the recommended nginx configuration, kept as revisions for operations to apply.

  saveNginx(body: string, sha256: string, actor: Actor, note?: string): number {
    const next = Number((this.db.prepare("SELECT COALESCE(MAX(revision), 0) + 1 AS n FROM nginx_revisions").get() as Row).n);
    this.db.prepare("INSERT INTO nginx_revisions (revision, body, sha256, saved_at, saved_by, note) VALUES (?, ?, ?, ?, ?, ?)").run(next, body, sha256, this.stamp(), actor.id, note ?? null);
    this.audit(actor, "nginx.revision", String(next), { sha256, note: note ?? null });
    return next;
  }

  nginxRevisions(): { revision: number; sha256: string; savedAt: string; savedBy: string; note: string | null }[] {
    return (this.db.prepare("SELECT revision, sha256, saved_at, saved_by, note FROM nginx_revisions ORDER BY revision DESC").all() as Row[]).map((r) => ({ revision: r.revision, sha256: r.sha256, savedAt: r.saved_at, savedBy: r.saved_by, note: r.note ?? null }));
  }

  nginxRevision(revision?: number): { revision: number; body: string; sha256: string; savedAt: string; savedBy: string; note: string | null } | undefined {
    const r = (revision === undefined ? this.db.prepare("SELECT * FROM nginx_revisions ORDER BY revision DESC LIMIT 1").get() : this.db.prepare("SELECT * FROM nginx_revisions WHERE revision = ?").get(revision)) as Row | undefined;
    return r && { revision: r.revision, body: r.body, sha256: r.sha256, savedAt: r.saved_at, savedBy: r.saved_by, note: r.note ?? null };
  }

  // Service ops §5.2, §6 (S4): takeover drafts, and the standalone instances and clusters they become when confirmed.
  // A draft is edited item by item while open; confirming (step 5) registers its items and closes it.

  private txDepth = 0;
  /** One transaction; work that opens another inside it joins this one. */
  private inTransaction<T>(work: () => T): T {
    if (this.txDepth) return work();
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try { const result = work(); this.db.exec("COMMIT"); return result; } catch (error) { this.db.exec("ROLLBACK"); throw error; } finally { this.txDepth--; }
  }

  private draftItems(draft: string): DraftItem[] {
    return (this.db.prepare("SELECT body FROM service_draft_items WHERE draft = ? ORDER BY rowid").all(draft) as Row[]).map((r) => JSON.parse(r.body));
  }

  private openDraft(id: string): Row {
    const d = this.db.prepare("SELECT * FROM service_drafts WHERE id = ?").get(id) as Row | undefined;
    if (!d) throw new StoreError("draft/unknown", `No takeover draft ${id}.`);
    if (d.state !== "open") throw new StoreError("draft/closed", `Takeover draft ${id} is ${d.state}.`);
    return d;
  }

  private checkItem(item: DraftItem, others: DraftItem[]) {
    const errors = checkDraftItem(item, others);
    if (errors.length) throw new StoreError("draft/item-invalid", `Draft item ${item?.id ?? "?"} is not valid.`, errors);
  }

  /** A new open draft from discoveries (sources: one job per host), with the items proposed from them. */
  createServiceDraft(environment: string, sources: { job: string; host: string }[], items: DraftItem[], actor: Actor): ServiceDraft {
    const id = `draft-${randomBytes(6).toString("hex")}`;
    items.forEach((item, i) => this.checkItem(item, items.filter((_, j) => j !== i)));
    if (new Set(items.map((x) => x.id)).size !== items.length) throw new StoreError("draft/item-invalid", "Two draft items have the same id.");
    const at = this.stamp();
    this.inTransaction(() => {
      this.db.prepare("INSERT INTO service_drafts (id, state, environment, sources, created_at, created_by, updated_at, updated_by) VALUES (?, 'open', ?, ?, ?, ?, ?, ?)")
        .run(id, environment, JSON.stringify(sources), at, actor.id, at, actor.id);
      for (const item of items) this.db.prepare("INSERT INTO service_draft_items (draft, id, kind, body, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)").run(id, item.id, item.kind, JSON.stringify(item), at, actor.id);
      this.insertAudit(actor, "service.draft-created", id, { sources, items: items.map((x) => x.id) });
    });
    return this.serviceDraft(id)!;
  }

  serviceDraft(id: string): ServiceDraft | undefined {
    const d = this.db.prepare("SELECT * FROM service_drafts WHERE id = ?").get(id) as Row | undefined;
    if (!d) return undefined;
    const items = (this.db.prepare("SELECT body, updated_at, updated_by FROM service_draft_items WHERE draft = ? ORDER BY rowid").all(id) as Row[])
      .map((r) => ({ ...JSON.parse(r.body), updatedAt: r.updated_at, updatedBy: r.updated_by }));
    return { id: d.id, state: d.state, environment: d.environment, sources: JSON.parse(d.sources), items, review: parse(d.review ?? null), createdAt: d.created_at, createdBy: d.created_by, updatedAt: d.updated_at, updatedBy: d.updated_by };
  }

  /** Drafts newest first, without their items. */
  serviceDrafts(state?: DraftState): Omit<ServiceDraft, "items" | "review">[] {
    return (this.db.prepare("SELECT * FROM service_drafts WHERE (?1 IS NULL OR state = ?1) ORDER BY created_at DESC, rowid DESC").all(state ?? null) as Row[])
      .map((d) => ({ id: d.id, state: d.state, environment: d.environment, sources: JSON.parse(d.sources), createdAt: d.created_at, createdBy: d.created_by, updatedAt: d.updated_at, updatedBy: d.updated_by }));
  }

  /** Adds an item to an open draft, or replaces the one with its id. */
  putServiceDraftItem(draft: string, given: DraftItem, actor: Actor): "added" | "changed" {
    // An item read back from serviceDraft() carries its updatedAt/updatedBy; they are the row's, not the item's.
    const { updatedAt: _a, updatedBy: _b, ...item } = given as DraftItem & { updatedAt?: string; updatedBy?: string };
    return this.inTransaction(() => {
      this.openDraft(draft);
      const others = this.draftItems(draft);
      this.checkItem(item as DraftItem, others);
      const exists = others.some((o) => o.id === item.id);
      const at = this.stamp();
      if (exists) this.db.prepare("UPDATE service_draft_items SET kind = ?, body = ?, updated_at = ?, updated_by = ? WHERE draft = ? AND id = ?").run(item.kind, JSON.stringify(item), at, actor.id, draft, item.id);
      else this.db.prepare("INSERT INTO service_draft_items (draft, id, kind, body, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)").run(draft, item.id, item.kind, JSON.stringify(item), at, actor.id);
      this.db.prepare("UPDATE service_drafts SET updated_at = ?, updated_by = ? WHERE id = ?").run(at, actor.id, draft);
      this.insertAudit(actor, exists ? "service.draft-item-changed" : "service.draft-item-added", `${draft}/${item.id}`, { kind: item.kind });
      return exists ? "changed" : "added";
    });
  }

  removeServiceDraftItem(draft: string, itemId: string, actor: Actor) {
    this.inTransaction(() => {
      this.openDraft(draft);
      if (!Number(this.db.prepare("DELETE FROM service_draft_items WHERE draft = ? AND id = ?").run(draft, itemId).changes)) throw new StoreError("draft/item-unknown", `Draft ${draft} has no item ${itemId}.`);
      this.db.prepare("UPDATE service_drafts SET updated_at = ?, updated_by = ? WHERE id = ?").run(this.stamp(), actor.id, draft);
      this.insertAudit(actor, "service.draft-item-removed", `${draft}/${itemId}`, null);
    });
  }

  /** The assessment again (step 5): every item's body replaced at once, the items themselves unchanged. */
  reassessServiceDraft(draft: string, items: DraftItem[], actor: Actor) {
    this.inTransaction(() => {
      this.openDraft(draft);
      const ids = new Set(this.draftItems(draft).map((i) => i.id));
      if (items.length !== ids.size || items.some((i) => !ids.has(i.id))) throw new StoreError("draft/item-invalid", "A reassessment keeps the draft's items.");
      const at = this.stamp();
      for (const item of items) this.db.prepare("UPDATE service_draft_items SET body = ?, updated_at = ?, updated_by = ? WHERE draft = ? AND id = ?").run(JSON.stringify(item), at, actor.id, draft, item.id);
      this.db.prepare("UPDATE service_drafts SET updated_at = ?, updated_by = ? WHERE id = ?").run(at, actor.id, draft);
      this.insertAudit(actor, "service.draft-assessed", draft, { findings: Object.fromEntries(items.map((i) => [i.id, (i.findings ?? []).length])) });
    });
  }

  /** The AI review's state (P1); written by the request and when the session ends, not an edit of the draft. */
  setServiceDraftReview(draft: string, review: DraftReview | null) {
    this.db.prepare("UPDATE service_drafts SET review = ? WHERE id = ?").run(review && JSON.stringify(review), draft);
  }

  /**
   * Confirms an open draft (§6 step 5): registers every item, keeps each one's imported configuration as its revision 1,
   * and closes the draft, all in one transaction. expected: the draft's updatedAt the confirmation was prepared on (the
   * files were read for that version of it); a draft changed meanwhile is refused.
   */
  confirmServiceDraft(draft: string, configs: Record<string, ServiceConfigBody>, actor: Actor, expected?: string): string[] {
    return this.inTransaction(() => {
      const d = this.openDraft(draft);
      if (expected !== undefined && d.updated_at !== expected) throw new StoreError("draft/changed", `Takeover draft ${draft} changed while it was being confirmed; confirm it again.`);
      const items = this.draftItems(draft);
      if (!items.length) throw new StoreError("draft/empty", `Takeover draft ${draft} has no items.`);
      const missing = items.filter((i) => !configs[i.id]);
      if (missing.length) throw new StoreError("draft/config-missing", "Every item needs its configuration imported.", missing.map((i) => i.id));
      const at = this.stamp();
      for (const item of items) {
        if (item.kind === "standalone") this.insertStandalone(item, d.environment, actor, draft);
        else this.insertCluster(item, d.environment, actor, draft);
        this.db.prepare("INSERT INTO service_configs (service, revision, body, source, saved_at, saved_by, via, note) VALUES (?, 1, ?, 'import', ?, ?, ?, ?)")
          .run(item.id, JSON.stringify(configs[item.id]), at, actor.id, actor.via, `Imported when takeover draft ${draft} was confirmed`);
        this.insertMemberFiles(item.id, configs[item.id]!, 1, at);
        this.insertServiceEvent({ service: item.id, member: null, at, kind: "config-imported", detail: { text: "Configuration revision 1 imported from the hosts", by: actor.id, revision: 1 } });
        this.insertAudit(actor, "service.config-imported", `${item.id}#1`, { files: configs[item.id]!.members.map((m) => ({ installation: `${m.host}:${m.installDir}`, files: m.files.map((f) => `${f.name} ${f.sha256.slice(0, 12)}`) })) });
      }
      this.db.prepare("UPDATE service_drafts SET state = 'confirmed', updated_at = ?, updated_by = ? WHERE id = ?").run(at, actor.id, draft);
      this.insertAudit(actor, "service.draft-confirmed", draft, { items: items.map((i) => i.id) });
      return items.map((i) => i.id);
    });
  }

  /** A service's configuration at a revision (the newest when none is given), sealed copies included. */
  serviceConfig(service: string, revision?: number): { service: string; revision: number; body: ServiceConfigBody; source: string; savedAt: string; savedBy: string; via: string; note: string | null; base: number | null; findings: ConfigFinding[] | null; review: unknown } | undefined {
    const r = (revision === undefined
      ? this.db.prepare("SELECT * FROM service_configs WHERE service = ? ORDER BY revision DESC LIMIT 1").get(service)
      : this.db.prepare("SELECT * FROM service_configs WHERE service = ? AND revision = ?").get(service, revision)) as Row | undefined;
    return r && { service: r.service, revision: r.revision, body: JSON.parse(r.body), source: r.source, savedAt: r.saved_at, savedBy: r.saved_by, via: r.via, note: r.note ?? null, base: r.base ?? null, findings: r.findings ? JSON.parse(r.findings) : null, review: r.review ? JSON.parse(r.review) : null };
  }

  serviceConfigRevisions(service: string): { revision: number; source: string; savedAt: string; savedBy: string; via: string; note: string | null; base: number | null }[] {
    return (this.db.prepare("SELECT revision, source, saved_at, saved_by, via, note, base FROM service_configs WHERE service = ? ORDER BY revision DESC").all(service) as Row[])
      .map((r) => ({ revision: r.revision, source: r.source, savedAt: r.saved_at, savedBy: r.saved_by, via: r.via, note: r.note ?? null, base: r.base ?? null }));
  }

  private insertMemberFiles(service: string, body: ServiceConfigBody, revision: number, at: string) {
    const insert = this.db.prepare("INSERT OR IGNORE INTO service_member_files (service, member, file, path, expected_sha256, revision, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const m of body.members) for (const f of m.files) insert.run(service, installKey(m), f.name, f.path, f.sha256, revision, at);
  }

  /** What each member's files should be now (§16.3): by member, since during a rolling change they are on different revisions. */
  serviceMemberFiles(service: string): ServiceMemberFile[] {
    return (this.db.prepare("SELECT * FROM service_member_files WHERE service = ? ORDER BY member, file").all(service) as Row[])
      .map((r) => ({ member: r.member, file: r.file, path: r.path, expectedSha256: r.expected_sha256, revision: r.revision, appliedAt: r.applied_at, change: r.change ?? null, actualSha256: r.actual_sha256 ?? null, actualAt: r.actual_at ?? null }));
  }

  /** What a sample saw of a member's files (§16.3): fingerprints by name; null, or a file left out, is not known. A sample older than what is recorded changes nothing. */
  setServiceMemberActuals(service: string, member: string, seen: ReadonlyMap<string, string | null> | null, at: string) {
    const rows = this.db.prepare("SELECT file FROM service_member_files WHERE service = ? AND member = ?").all(service, member) as Row[];
    const update = this.db.prepare("UPDATE service_member_files SET actual_sha256 = ?, actual_at = ? WHERE service = ? AND member = ? AND file = ? AND (actual_at IS NULL OR actual_at <= ?)");
    this.inTransaction(() => { for (const r of rows) update.run(seen?.get(r.file) ?? null, at, service, member, r.file, at); });
  }

  /**
   * Keeps one member's file as the host has it (§16.3): what it should be from now on, in a new revision unless the newest
   * already has it. Nothing on the host changes. It must still be the drift that was looked at: expected and the base.
   */
  adoptServiceFile(service: string, a: { member: string; file: string; base: number; expected: string; sha256: string; split: ServiceConfigBody | null; body: ServiceConfigBody | null; findings: ConfigFinding[]; note: string | null }, actor: Actor): number {
    const revision = this.adoptServiceFileRow(service, a, actor);
    this.keptFilesChanged(service);
    return revision;
  }

  private adoptServiceFileRow(service: string, a: { member: string; file: string; base: number; expected: string; sha256: string; split: ServiceConfigBody | null; body: ServiceConfigBody | null; findings: ConfigFinding[]; note: string | null }, actor: Actor): number {
    return this.inTransaction(() => {
      const latest = (this.db.prepare("SELECT MAX(revision) AS n FROM service_configs WHERE service = ?").get(service) as Row).n as number | null;
      if (latest !== a.base) throw new StoreError("drift/stale", `The configuration of ${service} is at revision ${latest} now: look at the differences again.`);
      const row = this.db.prepare("SELECT expected_sha256 FROM service_member_files WHERE service = ? AND member = ? AND file = ?").get(service, a.member, a.file) as Row | undefined;
      if (row?.expected_sha256 !== a.expected) throw new StoreError("drift/stale", `${a.file} of ${a.member} should be something else now: look at the differences again.`);
      const at = this.stamp();
      let revision = latest;
      if (a.body) {
        const insert = this.db.prepare("INSERT INTO service_configs (service, revision, body, source, saved_at, saved_by, via, note, base, findings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
        if (a.split) {
          revision++;
          insert.run(service, revision, JSON.stringify(a.split), "split", at, actor.id, actor.via, "Split into a common layer and node overrides for the first edit", revision - 1, null);
          this.insertServiceEvent({ service, member: null, at, kind: "config-saved", detail: { text: `Configuration revision ${revision} saved: split into layers for the first edit`, by: actor.id, revision } });
          this.insertAudit(actor, "service.config-split", `${service}#${revision}`, { base: revision - 1 });
        }
        revision++;
        insert.run(service, revision, JSON.stringify(a.body), "adopt", at, actor.id, actor.via, a.note, revision - 1, JSON.stringify(a.findings));
        this.insertServiceEvent({ service, member: a.member, at, kind: "config-saved", detail: { text: `Configuration revision ${revision} saved: ${a.file} adopted from the host${a.note ? `: ${a.note}` : ""}`, by: actor.id, revision } });
      }
      this.db.prepare("UPDATE service_member_files SET expected_sha256 = ?, revision = ?, applied_at = ?, change = NULL WHERE service = ? AND member = ? AND file = ?").run(a.sha256, revision, at, service, a.member, a.file);
      this.insertAudit(actor, "service.config-adopted", `${service}#${revision}`, { member: a.member, file: a.file, base: a.base, newRevision: Boolean(a.body) });
      return revision;
    });
  }

  /** A member's files as a change has just left them (§16.3): what they should be from now on, and what they are, so that no older sample calls it drift. */
  setMemberFilesApplied(service: string, member: string, files: { file: string; path: string; sha256: string; revision: number }[], change: string) {
    this.inTransaction(() => this.upsertMemberFiles(service, member, files, change));
    this.keptFilesChanged(service);
  }

  private upsertMemberFiles(service: string, member: string, files: { file: string; path: string; sha256: string; revision: number }[], change: string) {
    const at = this.stamp();
    const upsert = this.db.prepare(`INSERT INTO service_member_files (service, member, file, path, expected_sha256, revision, applied_at, change, actual_sha256, actual_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (service, member, file) DO UPDATE SET path = excluded.path, expected_sha256 = excluded.expected_sha256, revision = excluded.revision, applied_at = excluded.applied_at, change = excluded.change, actual_sha256 = excluded.actual_sha256, actual_at = excluded.actual_at`);
    for (const f of files) upsert.run(service, member, f.file, f.path, f.sha256, f.revision, at, change, f.sha256, at);
  }

  /** §16.3 (S31): the cluster as a full change has just left it, in one go: what each member should have from now on, the timeline, and the change itself. */
  setFullChangeApplied(c: Pick<ServiceChange, "id" | "service" | "state" | "phase" | "currentMember" | "message" | "finishedAt" | "progress">, members: { member: string; files: { file: string; path: string; sha256: string; revision: number }[] }[], events: Omit<ServiceEvent, "id">[]) {
    this.inTransaction(() => {
      for (const m of members) this.upsertMemberFiles(c.service, m.member, m.files, c.id);
      for (const e of events) this.insertServiceEvent(e);
      this.updateServiceChange(c.id, c);
    });
    this.keptFilesChanged(c.service);
  }

  /** How a member is started from now on (§16.3): what the running process had. */
  setServiceMemberStart(service: string, member: string, environment: Record<string, string> | null, limits: unknown) {
    for (const [table, owner] of [["service_standalones", "id"], ["service_nodes", "cluster"]] as const) {
      for (const r of this.db.prepare(`SELECT rowid AS row_id, * FROM ${table} WHERE ${owner} = ?`).all(service) as Row[]) {
        if (installKey(this.toMember(r)) === member) this.db.prepare(`UPDATE ${table} SET start_env = ?, start_limits = ? WHERE rowid = ?`).run(environment && JSON.stringify(environment), limits === null ? null : JSON.stringify(limits), r.row_id);
      }
    }
  }

  // §16.3: changes of a service and their steps. services/changes.ts decides; here is only what they are.
  private toChange(r: Row): ServiceChange {
    return { id: r.id, service: r.service, kind: r.kind, revision: r.revision ?? null, mode: r.mode, phase: r.phase, state: r.state, plan: JSON.parse(r.plan), options: JSON.parse(r.options), currentMember: r.current_member ?? null, reason: r.reason ?? null, message: r.message ?? null, progress: JSON.parse(r.progress), createdAt: r.created_at, createdBy: r.created_by, via: r.via, finishedAt: r.finished_at ?? null };
  }

  /** One change at a time per service, also while it is stopped (the unique index); the timeline and the audit in the same step. */
  createServiceChange(c: { id: string; service: string; kind: string; revision: number | null; mode: string; phase: string; plan: unknown; options: unknown; reason: string | null; progress: unknown; text: string }, actor: Actor): ServiceChange {
    return this.inTransaction(() => {
      const active = this.db.prepare("SELECT id, state FROM service_changes WHERE service = ? AND state IN ('running', 'paused', 'stopped')").get(c.service) as Row | undefined;
      if (active) throw new StoreError("service-change/active", `Change ${active.id} of ${c.service} is ${active.state}: finish or close it first.`);
      const at = this.stamp();
      this.db.prepare("INSERT INTO service_changes (id, service, kind, revision, mode, phase, state, plan, options, reason, progress, created_at, created_by, via) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)")
        .run(c.id, c.service, c.kind, c.revision, c.mode, c.phase, JSON.stringify(c.plan), JSON.stringify(c.options), c.reason, JSON.stringify(c.progress), at, actor.id, actor.via);
      this.insertServiceEvent({ service: c.service, member: null, at, kind: "change-started", detail: { text: c.text, by: actor.id, change: c.id } });
      this.insertAudit(actor, "service.change-started", `${c.service}/${c.id}`, { kind: c.kind, revision: c.revision, mode: c.mode, reason: c.reason });
      return this.serviceChange(c.service, c.id)!;
    });
  }

  serviceChange(service: string, id: string): ServiceChange | undefined {
    const r = this.db.prepare("SELECT * FROM service_changes WHERE service = ? AND id = ?").get(service, id) as Row | undefined;
    return r && this.toChange(r);
  }

  serviceChanges(service: string, limit = 50): ServiceChange[] {
    return (this.db.prepare("SELECT * FROM service_changes WHERE service = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(service, limit) as Row[]).map((r) => this.toChange(r));
  }

  /** The change holding a service: running, paused or stopped. */
  activeServiceChange(service: string): ServiceChange | undefined {
    const r = this.db.prepare("SELECT * FROM service_changes WHERE service = ? AND state IN ('running', 'paused', 'stopped')").get(service) as Row | undefined;
    return r && this.toChange(r);
  }

  activeServiceChanges(): ServiceChange[] {
    return (this.db.prepare("SELECT * FROM service_changes WHERE state IN ('running', 'paused', 'stopped') ORDER BY created_at").all() as Row[]).map((r) => this.toChange(r));
  }

  runningServiceChanges(): ServiceChange[] {
    return (this.db.prepare("SELECT * FROM service_changes WHERE state = 'running' ORDER BY created_at").all() as Row[]).map((r) => this.toChange(r));
  }

  updateServiceChange(id: string, c: Pick<ServiceChange, "state" | "phase" | "currentMember" | "message" | "finishedAt" | "progress">) {
    this.db.prepare("UPDATE service_changes SET state = ?, phase = ?, current_member = ?, message = ?, finished_at = ?, progress = ? WHERE id = ?").run(c.state, c.phase, c.currentMember, c.message, c.finishedAt, JSON.stringify(c.progress), id);
  }

  private toChangeStep(r: Row): ServiceChangeStep {
    return { change: r.change, seq: r.seq, member: r.member ?? null, step: r.step, state: r.state, job: r.job ?? null, deadline: r.deadline, startedAt: r.started_at, finishedAt: r.finished_at ?? null, detail: r.detail ? JSON.parse(r.detail) : {} };
  }

  addServiceChangeStep(s: { change: string; member: string | null; step: string; job: string | null; deadline: string; startedAt: string }): ServiceChangeStep {
    const seq = ((this.db.prepare("SELECT MAX(seq) AS n FROM service_change_steps WHERE change = ?").get(s.change) as Row).n as number | null ?? 0) + 1;
    this.db.prepare("INSERT INTO service_change_steps (change, seq, member, step, state, job, deadline, started_at) VALUES (?, ?, ?, ?, 'running', ?, ?, ?)").run(s.change, seq, s.member, s.step, s.job, s.deadline, s.startedAt);
    return { ...s, seq, state: "running", finishedAt: null, detail: {} };
  }

  updateServiceChangeStep(change: string, seq: number, s: { state?: ServiceChangeStep["state"]; finishedAt?: string; detail?: Record<string, unknown> }) {
    this.db.prepare("UPDATE service_change_steps SET state = COALESCE(?, state), finished_at = COALESCE(?, finished_at), detail = COALESCE(?, detail) WHERE change = ? AND seq = ?").run(s.state ?? null, s.finishedAt ?? null, s.detail ? JSON.stringify(s.detail) : null, change, seq);
  }

  serviceChangeSteps(change: string): ServiceChangeStep[] {
    return (this.db.prepare("SELECT * FROM service_change_steps WHERE change = ? ORDER BY seq").all(change) as Row[]).map((r) => this.toChangeStep(r));
  }

  runningServiceChangeStep(change: string): ServiceChangeStep | undefined {
    const r = this.db.prepare("SELECT * FROM service_change_steps WHERE change = ? AND state = 'running' ORDER BY seq DESC LIMIT 1").get(change) as Row | undefined;
    return r && this.toChangeStep(r);
  }

  /** A job nobody will look at again (a change's round of svc-state). */
  dropExecutorJob(id: string) {
    this.db.prepare("DELETE FROM executor_jobs WHERE id = ?").run(id);
  }

  private toConfigDraft(r: Row): ServiceConfigDraft {
    return {
      id: r.id, service: r.service, base: r.base_revision, state: r.state, changes: JSON.parse(r.changes), note: r.note ?? null, findings: r.findings ? JSON.parse(r.findings) : [],
      createdAt: r.created_at, createdBy: r.created_by, via: r.via, updatedAt: r.updated_at, updatedBy: r.updated_by, savedRevision: r.saved_revision ?? null,
    };
  }

  /** A configuration draft, its sealed values included (services/configedit.ts makes what the pages get). */
  serviceConfigDraft(service: string, id: string): ServiceConfigDraft | undefined {
    const r = this.db.prepare("SELECT * FROM service_config_drafts WHERE service = ? AND id = ?").get(service, id) as Row | undefined;
    return r && this.toConfigDraft(r);
  }

  serviceConfigDrafts(service: string, state?: ServiceConfigDraft["state"]): ServiceConfigDraft[] {
    const rows = state
      ? this.db.prepare("SELECT * FROM service_config_drafts WHERE service = ? AND state = ? ORDER BY created_at DESC, id").all(service, state)
      : this.db.prepare("SELECT * FROM service_config_drafts WHERE service = ? ORDER BY created_at DESC, id").all(service);
    return (rows as Row[]).map((r) => this.toConfigDraft(r));
  }

  createServiceConfigDraft(d: { service: string; base: number; changes: DraftChange[]; note: string | null; findings: ConfigFinding[]; audit: unknown }, actor: Actor): ServiceConfigDraft {
    const id = `cfg-${randomBytes(6).toString("hex")}`;
    const at = this.stamp();
    this.inTransaction(() => {
      this.db.prepare("INSERT INTO service_config_drafts (id, service, base_revision, state, changes, note, findings, created_at, created_by, via, updated_at, updated_by) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, d.service, d.base, JSON.stringify(d.changes), d.note, JSON.stringify(d.findings), at, actor.id, actor.via, at, actor.id);
      this.insertAudit(actor, "service.config-draft-created", `${d.service}/${id}`, { base: d.base, changes: d.audit });
    });
    return this.serviceConfigDraft(d.service, id)!;
  }

  private openConfigDraft(service: string, id: string): ServiceConfigDraft {
    const d = this.serviceConfigDraft(service, id);
    if (!d) throw new StoreError("config-draft/unknown", `No configuration draft ${id} of ${service}.`);
    if (d.state !== "open") throw new StoreError("config-draft/closed", `Configuration draft ${id} is ${d.state}.`);
    return d;
  }

  updateServiceConfigDraft(service: string, id: string, d: { base: number; changes: DraftChange[]; note: string | null; findings: ConfigFinding[]; audit: unknown }, actor: Actor): ServiceConfigDraft {
    this.inTransaction(() => {
      this.openConfigDraft(service, id);
      this.db.prepare("UPDATE service_config_drafts SET base_revision = ?, changes = ?, note = ?, findings = ?, updated_at = ?, updated_by = ? WHERE id = ?")
        .run(d.base, JSON.stringify(d.changes), d.note, JSON.stringify(d.findings), this.stamp(), actor.id, id);
      this.insertAudit(actor, "service.config-draft-updated", `${service}/${id}`, { base: d.base, changes: d.audit });
    });
    return this.serviceConfigDraft(service, id)!;
  }

  discardServiceConfigDraft(service: string, id: string, actor: Actor): ServiceConfigDraft {
    this.inTransaction(() => {
      this.openConfigDraft(service, id);
      this.db.prepare("UPDATE service_config_drafts SET state = 'discarded', updated_at = ?, updated_by = ? WHERE id = ?").run(this.stamp(), actor.id, id);
      this.insertAudit(actor, "service.config-draft-discarded", `${service}/${id}`, null);
    });
    return this.serviceConfigDraft(service, id)!;
  }

  /**
   * A draft becomes a revision (nothing on the hosts changes). It must have been made on the newest revision. split: a
   * cluster's first edit keeps its files in layers as a revision of its own first. Answers the draft's revision.
   */
  saveServiceConfigDraft(service: string, id: string, out: { split: ServiceConfigBody | null; body: ServiceConfigBody; findings: ConfigFinding[]; note: string | null; audit: unknown }, actor: Actor): number {
    return this.inTransaction(() => {
      const d = this.openConfigDraft(service, id);
      const latest = (this.db.prepare("SELECT MAX(revision) AS n FROM service_configs WHERE service = ?").get(service) as Row).n as number | null;
      if (latest !== d.base) throw new StoreError("config-draft/stale", `The configuration of ${service} is at revision ${latest}, this draft was made on ${d.base}: move it to the newest revision first.`);
      const at = this.stamp();
      const insert = this.db.prepare("INSERT INTO service_configs (service, revision, body, source, saved_at, saved_by, via, note, base, findings) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      let revision = latest;
      if (out.split) {
        revision++;
        insert.run(service, revision, JSON.stringify(out.split), "split", at, actor.id, actor.via, "Split into a common layer and node overrides for the first edit", revision - 1, null);
        this.insertServiceEvent({ service, member: null, at, kind: "config-saved", detail: { text: `Configuration revision ${revision} saved: split into layers for the first edit`, by: actor.id, revision } });
        this.insertAudit(actor, "service.config-split", `${service}#${revision}`, { base: revision - 1, draft: id });
      }
      revision++;
      insert.run(service, revision, JSON.stringify(out.body), "edit", at, actor.id, actor.via, out.note, revision - 1, JSON.stringify(out.findings));
      this.insertServiceEvent({ service, member: null, at, kind: "config-saved", detail: { text: `Configuration revision ${revision} saved${out.note ? `: ${out.note}` : ""}`, by: actor.id, revision, draft: id } });
      this.insertAudit(actor, "service.config-saved", `${service}#${revision}`, { base: revision - 1, draft: id, draftedVia: d.via, changes: out.audit });
      this.db.prepare("UPDATE service_config_drafts SET state = 'saved', saved_revision = ?, findings = ?, note = ?, updated_at = ?, updated_by = ? WHERE id = ?").run(revision, JSON.stringify(out.findings), out.note, at, actor.id, id);
      return revision;
    });
  }

  /** §16.3: an earlier revision's files saved again as the newest ("back to revision N"). Nothing on the hosts changes: it is applied like any other. */
  saveServiceConfigRollback(service: string, r: { from: number; base: number; body: ServiceConfigBody; findings: ConfigFinding[]; note: string | null }, actor: Actor): number {
    return this.inTransaction(() => {
      const latest = (this.db.prepare("SELECT MAX(revision) AS n FROM service_configs WHERE service = ?").get(service) as Row).n as number | null;
      if (latest !== r.base) throw new StoreError("config-rollback/stale", `The configuration of ${service} is at revision ${latest} now: look again.`);
      const at = this.stamp(), revision = latest + 1;
      this.db.prepare("INSERT INTO service_configs (service, revision, body, source, saved_at, saved_by, via, note, base, findings) VALUES (?, ?, ?, 'rollback', ?, ?, ?, ?, ?, ?)")
        .run(service, revision, JSON.stringify(r.body), at, actor.id, actor.via, r.note, latest, JSON.stringify(r.findings));
      this.insertServiceEvent({ service, member: null, at, kind: "config-saved", detail: { text: `Configuration revision ${revision} saved: back to revision ${r.from}${r.note ? `: ${r.note}` : ""}`, by: actor.id, revision } });
      this.insertAudit(actor, "service.config-rollback", `${service}#${revision}`, { from: r.from, base: latest });
      return revision;
    });
  }

  /** The AI review of a revision (§16.3): written when it starts and when its session ends, not an edit of the revision. */
  setServiceConfigReview(service: string, revision: number, review: ConfigReview) {
    this.db.prepare("UPDATE service_configs SET review = ? WHERE service = ? AND revision = ?").run(JSON.stringify(review), service, revision);
  }

  runningConfigReviews(): { service: string; revision: number; review: ConfigReview }[] {
    return (this.db.prepare("SELECT service, revision, review FROM service_configs WHERE review LIKE '%\"state\":\"running\"%'").all() as Row[]).map((r) => ({ service: r.service, revision: r.revision, review: JSON.parse(r.review) }));
  }

  /**
   * §16.2 "removing a service only stops managing it": soft delete (the row stays, with its history; registering the id again
   * first moves the removed service's rows to an archive id: archiveRemovedService, rc.20). Refused while a change holds the service (running, paused or stopped). The hosts' files and
   * NiFi are not touched; the watch list loses it at once (standalones() and clusters() skip removed rows). What is kept is
   * history (revisions, events, samples: the retention prunes them); what is dropped is what could still act or leak: the
   * start environments, the open configuration drafts' changes, and the open alerts (closed, with an event).
   */
  removeService(id: string, actor: Actor): { id: string; kind: "standalone" | "cluster"; members: string[] } {
    return this.inTransaction(() => {
      const at = this.stamp();
      const standalone = this.db.prepare("SELECT * FROM service_standalones WHERE id = ? AND removed_at IS NULL").get(id) as Row | undefined;
      const cluster = standalone ? undefined : this.db.prepare("SELECT * FROM service_clusters WHERE id = ? AND removed_at IS NULL").get(id) as Row | undefined;
      if (!standalone && !cluster) throw new StoreError("service/unknown", `No standalone instance or cluster ${id}.`);
      const holding = this.activeServiceChange(id);
      if (holding) throw new StoreError("service-change/active", `Change ${holding.id} is ${holding.state}: finish or close it before removing ${id}.`);
      let members: string[];
      if (standalone) {
        members = [installKey({ host: standalone.host, installDir: standalone.install_dir })];
        this.db.prepare("UPDATE service_standalones SET removed_at = ?, removed_by = ?, start_env = NULL WHERE id = ?").run(at, actor.id, id);
      } else {
        members = (this.db.prepare("SELECT host, install_dir FROM service_nodes WHERE cluster = ? AND removed_at IS NULL ORDER BY host, install_dir").all(id) as Row[]).map((n) => installKey({ host: n.host, installDir: n.install_dir }));
        this.db.prepare("UPDATE service_nodes SET removed_at = ?, start_env = NULL WHERE cluster = ? AND removed_at IS NULL").run(at, id);
        this.db.prepare("UPDATE service_clusters SET removed_at = ?, removed_by = ? WHERE id = ?").run(at, actor.id, id);
      }
      // (resolveServiceAlert has its own transaction, and they do not nest.)
      for (const a of this.db.prepare("SELECT id, member, rule, level FROM service_alerts WHERE service = ? AND state = 'open'").all(id) as Row[]) {
        this.db.prepare("UPDATE service_alerts SET state = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ?").run(at, at, a.id);
        this.insertServiceEvent({ service: id, member: a.member === "*" ? null : a.member, at, kind: "alert-resolved", detail: { text: "The service was removed from operations", by: actor.id, alert: a.id, rule: a.rule, level: a.level } });
      }
      this.db.prepare("UPDATE service_config_drafts SET state = 'discarded', changes = '[]', updated_at = ?, updated_by = ? WHERE service = ? AND state = 'open'").run(at, actor.id, id);
      this.insertServiceEvent({ service: id, member: null, at, kind: "removed", detail: { text: "Removed from operations: NiFi and its files are untouched", by: actor.id, members } });
      this.insertAudit(actor, "service.removed", id, { kind: standalone ? "standalone" : "cluster", members });
      return { id, kind: standalone ? "standalone" : "cluster", members };
    });
  }

  /** Closes an open draft without registering anything; its items stay for the record. */
  discardServiceDraft(draft: string, actor: Actor) {
    this.inTransaction(() => {
      this.openDraft(draft);
      this.db.prepare("UPDATE service_drafts SET state = 'discarded', updated_at = ?, updated_by = ? WHERE id = ?").run(this.stamp(), actor.id, draft);
      this.insertAudit(actor, "service.draft-discarded", draft, null);
    });
  }

  /**
   * The registered standalone instance or cluster node using an installation (host, installation, conf directory:
   * one unpacked NiFi may run several instances, each with its own conf directory), if any.
   */
  serviceUsing(host: string, installDir: string, confDir?: string | null): string | undefined {
    const dir = installDir.replace(/\/+$/, "");
    const conf = confDirOf({ installDir: dir, confDir });
    const same = "host = ? AND install_dir = ? AND COALESCE(conf_dir, install_dir || '/conf') = ?";
    const s = this.db.prepare(`SELECT id FROM service_standalones WHERE ${same} AND removed_at IS NULL`).get(host, dir, conf) as Row | undefined;
    if (s) return s.id;
    const n = this.db.prepare(`SELECT n.cluster FROM service_nodes n JOIN service_clusters c ON c.id = n.cluster WHERE ${same.replace(/(host|install_dir|conf_dir)\b/g, "n.$1")} AND n.removed_at IS NULL AND c.removed_at IS NULL`).get(host, dir, conf) as Row | undefined;
    return n?.cluster;
  }

  // A removed service's id may be registered again (rc.20): checkRegistration first moves the removed one's rows to an archive id.
  private checkRegistration(item: DraftItem, members: ServiceMember[], actor: Actor) {
    this.checkItem(item, []);
    if (this.db.prepare("SELECT 1 FROM service_standalones WHERE id = ?1 AND removed_at IS NULL UNION SELECT 1 FROM service_clusters WHERE id = ?1 AND removed_at IS NULL").get(item.id))
      throw new StoreError("service/exists", `A service ${item.id} is already registered.`);
    const used = members.map((m) => [m, this.serviceUsing(m.host, m.installDir, m.confDir)] as const).filter(([, s]) => s);
    if (used.length) throw new StoreError("service/install-used", "An installation is already registered.", used.map(([m, s]) => `${installKey(m)} is in ${s}`));
    this.archiveRemovedService(item.id, actor);
  }

  /**
   * rc.20: a removed service whose id is registered again keeps its history under "<id>~removed-<removed at, UTC
   * YYYYMMDDHHmmss>": every row of SERVICE_ID_COLUMNS moves to that id, so the new service starts with nothing of the old
   * one's (revisions, changes, samples, certificate binding, drafts, events, to-dos). Inside the caller's transaction.
   * JSON bodies that mention the id (event details, executor requests, graph runs) and the audit are records of their time and
   * stay as they are; the move itself is audited.
   */
  private archiveRemovedService(id: string, actor: Actor) {
    const old = this.db.prepare("SELECT removed_at FROM service_standalones WHERE id = ?1 AND removed_at IS NOT NULL UNION ALL SELECT removed_at FROM service_clusters WHERE id = ?1 AND removed_at IS NOT NULL").get(id) as Row | undefined;
    if (!old) return;
    const base = `${id}~removed-${String(old.removed_at).replace(/\D/g, "").slice(0, 14)}`;
    const taken = (to: string) => this.db.prepare("SELECT 1 FROM service_standalones WHERE id = ?1 UNION SELECT 1 FROM service_clusters WHERE id = ?1").get(to);
    let to = base;
    for (let n = 2; taken(to); n++) to = `${base}-${n}`;
    // service_nodes.cluster references service_clusters(id): checked at commit, when both have moved.
    this.db.exec("PRAGMA defer_foreign_keys = ON");
    for (const [table, column] of SERVICE_ID_COLUMNS) this.db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(to, id);
    this.insertAudit(actor, "service.archived", id, { as: to, removedAt: old.removed_at });
  }

  /** Registers a standalone instance (step 5 does it when a draft is confirmed). */
  addStandalone(s: DraftStandalone, environment: string, actor: Actor, draft: string | null = null) {
    this.inTransaction(() => this.insertStandalone(s, environment, actor, draft));
  }

  /** Registers a cluster with its nodes. */
  addCluster(c: DraftCluster, environment: string, actor: Actor, draft: string | null = null) {
    this.inTransaction(() => this.insertCluster(c, environment, actor, draft));
  }

  // The registrations themselves, inside the caller's transaction (transactions do not nest).
  private insertStandalone(s: DraftStandalone, environment: string, actor: Actor, draft: string | null) {
    this.checkRegistration(s, [s.member], actor);
    const m = s.member;
    this.db.prepare(`INSERT INTO service_standalones (id, service, profile, version, environment, host, install_dir, conf_dir, service_user, start_env, ports, web_url, draft, discovery, created_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.id, s.service, s.profile, s.version, environment, m.host, m.installDir.replace(/\/+$/, ""), confDirOf(m), m.serviceUser,
      m.startEnvironment && JSON.stringify(m.startEnvironment), JSON.stringify(m.ports), s.webUrl, draft, m.discovery ? JSON.stringify(m.discovery) : null, this.stamp(), actor.id);
    this.insertAudit(actor, "service.standalone-added", s.id, { host: m.host, installDir: m.installDir, confDir: confDirOf(m), version: s.version, draft });
    this.insertServiceEvent({ service: s.id, member: null, at: this.stamp(), kind: "taken-over", detail: { text: `Taken over${draft ? ` from draft ${draft}` : ""}`, by: actor.id } });
  }

  private insertCluster(c: DraftCluster, environment: string, actor: Actor, draft: string | null) {
    this.checkRegistration(c, c.nodes, actor);
    const at = this.stamp();
    this.db.prepare(`INSERT INTO service_clusters (id, service, profile, version, environment, zookeeper, zookeeper_root, web_url, draft, created_at, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.id, c.service, c.profile, c.version, environment, c.zookeeper, c.zookeeperRoot, c.webUrl, draft, at, actor.id);
    for (const n of c.nodes) {
      this.db.prepare(`INSERT INTO service_nodes (cluster, host, install_dir, conf_dir, service_user, start_env, control, ports, node_address, discovery, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(c.id, n.host, n.installDir.replace(/\/+$/, ""), confDirOf(n), n.serviceUser, n.startEnvironment && JSON.stringify(n.startEnvironment), "nifi.sh", JSON.stringify(n.ports), n.nodeAddress ?? null, n.discovery ? JSON.stringify(n.discovery) : null, at);
    }
    this.insertAudit(actor, "service.cluster-added", c.id, { nodes: c.nodes.map(installKey), version: c.version, draft });
    this.insertServiceEvent({ service: c.id, member: null, at, kind: "taken-over", detail: { text: `Taken over${draft ? ` from draft ${draft}` : ""}`, by: actor.id } });
  }

  private toMember(r: Row): ServiceMember & { control?: string } {
    return { host: r.host, installDir: r.install_dir, confDir: r.conf_dir ?? confDirOf({ installDir: r.install_dir }), serviceUser: r.service_user ?? null, startEnvironment: parse(r.start_env), ...(r.start_limits ? { startLimits: parse(r.start_limits) } : {}), ports: JSON.parse(r.ports), ...(r.node_address !== undefined ? { nodeAddress: r.node_address ?? null } : {}), discovery: parse(r.discovery), ...(r.control ? { control: r.control } : {}) };
  }

  standalones(): (DraftStandalone & Registered)[] {
    return (this.db.prepare("SELECT * FROM service_standalones WHERE removed_at IS NULL ORDER BY id").all() as Row[]).map((r) => ({
      kind: "standalone", id: r.id, service: r.service, profile: r.profile, version: r.version, webUrl: r.web_url ?? null, member: this.toMember(r),
      nginxUrl: r.nginx_url ?? null, nginxCheck: parse(r.nginx_check ?? null),
      environment: r.environment, draft: r.draft ?? null, createdAt: r.created_at, createdBy: r.created_by,
    }));
  }

  clusters(): (DraftCluster & Registered)[] {
    return (this.db.prepare("SELECT * FROM service_clusters WHERE removed_at IS NULL ORDER BY id").all() as Row[]).map((r) => ({
      kind: "cluster", id: r.id, service: r.service, profile: r.profile, version: r.version, webUrl: r.web_url ?? null, zookeeper: r.zookeeper ?? null, zookeeperRoot: r.zookeeper_root ?? null,
      nginxUrl: r.nginx_url ?? null, nginxCheck: parse(r.nginx_check ?? null),
      nodes: (this.db.prepare("SELECT * FROM service_nodes WHERE cluster = ? AND removed_at IS NULL ORDER BY host, install_dir").all(r.id) as Row[]).map((n) => this.toMember(n)),
      environment: r.environment, draft: r.draft ?? null, createdAt: r.created_at, createdBy: r.created_by,
    }));
  }

  // §15.3: the collector's samples as the service executors send them. Step 2 keeps each with its flat numbers
  // (point: the Metrics tab and the rollups); bulletins and certificates go to their own tables (services/metrics.ts).
  addServiceSamples(samples: { service: string; member: string; at: string; point?: Point | null }[]) {
    if (!samples.length) return;
    const at = this.stamp();
    const insert = this.db.prepare("INSERT INTO service_samples (service, member, at, body, received_at, point) VALUES (?, ?, ?, ?, ?, ?)");
    this.inTransaction(() => { for (const { point, ...s } of samples) insert.run(s.service, s.member, s.at, JSON.stringify(s), at, point ? JSON.stringify(point) : null); });
  }

  /** The newest sample of each member of a service. */
  latestServiceSamples(service: string): { member: string; at: string; receivedAt: string; body: Record<string, unknown>; point: Point | null }[] {
    return (this.db.prepare(`SELECT member, at, body, received_at, point FROM service_samples s WHERE service = ?1
      AND rowid = (SELECT rowid FROM service_samples WHERE service = ?1 AND member = s.member ORDER BY at DESC, rowid DESC LIMIT 1) ORDER BY member`).all(service) as Row[])
      .map((r) => ({ member: r.member, at: r.at, receivedAt: r.received_at, body: JSON.parse(r.body), point: parse(r.point ?? null) }));
  }

  /** A member's newest sample before a time (the previous one, for the rates). */
  serviceSampleBefore(service: string, member: string, before: string): { at: string; body: Record<string, unknown>; point: Point | null } | undefined {
    const r = this.db.prepare("SELECT at, body, point FROM service_samples WHERE service = ? AND member = ? AND at < ? ORDER BY at DESC, rowid DESC LIMIT 1").get(service, member, before) as Row | undefined;
    return r ? { at: r.at, body: JSON.parse(r.body), point: parse(r.point ?? null) } : undefined;
  }

  /** The flat numbers of a service's samples in [from, to), oldest first. */
  servicePoints(service: string, from: string, to: string): { member: string; at: string; point: Point }[] {
    return (this.db.prepare("SELECT member, at, point FROM service_samples WHERE service = ? AND at >= ? AND at < ? AND point IS NOT NULL ORDER BY at").all(service, from, to) as Row[])
      .map((r) => ({ member: r.member, at: r.at, point: JSON.parse(r.point) }));
  }

  /** Owner 2026-11-07: the newest back pressure summary of a service's samples at or after a time (the executor reads
   *  it every few minutes, so most samples carry none). */
  latestServiceBackpressure(service: string, since: string): { member: string; at: string; backpressure: Record<string, unknown> } | undefined {
    const r = this.db.prepare(`SELECT member, at, json_extract(body, '$.nifi.backpressure') AS bp FROM service_samples
      WHERE service = ? AND at >= ? AND json_extract(body, '$.nifi.backpressure') IS NOT NULL ORDER BY at DESC, rowid DESC LIMIT 1`).get(service, since) as Row | undefined;
    return r ? { member: r.member, at: r.at, backpressure: JSON.parse(r.bp) } : undefined;
  }

  /** Ops step 3b (B3 stuck): every back pressure reading of a service at or after a time, oldest first. */
  serviceBackpressures(service: string, since: string): { member: string; at: string; backpressure: Record<string, unknown> }[] {
    return (this.db.prepare(`SELECT member, at, json_extract(body, '$.nifi.backpressure') AS bp FROM service_samples
      WHERE service = ? AND at >= ? AND json_extract(body, '$.nifi.backpressure') IS NOT NULL ORDER BY at, rowid`).all(service, since) as Row[])
      .map((r) => ({ member: r.member, at: r.at, backpressure: JSON.parse(r.bp) }));
  }

  /** The members with samples at or after a time, with their oldest such sample. */
  sampledMembers(since: string): { service: string; member: string; first: string }[] {
    return (this.db.prepare("SELECT service, member, MIN(at) AS first FROM service_samples WHERE at >= ? AND point IS NOT NULL GROUP BY service, member").all(since) as Row[])
      .map((r) => ({ service: r.service, member: r.member, first: r.first }));
  }

  /** The newest 5-minute bucket rolled up for a member. */
  lastServiceRollup(service: string, member: string): string | undefined {
    return ((this.db.prepare("SELECT MAX(bucket) AS b FROM service_rollups WHERE service = ? AND member = ?").get(service, member) as Row | undefined)?.b as string | null) ?? undefined;
  }

  memberPoints(service: string, member: string, from: string, to: string): { at: string; point: Point }[] {
    return (this.db.prepare("SELECT at, point FROM service_samples WHERE service = ? AND member = ? AND at >= ? AND at < ? AND point IS NOT NULL ORDER BY at").all(service, member, from, to) as Row[])
      .map((r) => ({ at: r.at, point: JSON.parse(r.point) }));
  }

  putServiceRollups(rows: { service: string; member: string; bucket: string; body: unknown }[]) {
    if (!rows.length) return;
    const put = this.db.prepare("INSERT OR REPLACE INTO service_rollups (service, member, bucket, body) VALUES (?, ?, ?, ?)");
    this.inTransaction(() => { for (const r of rows) put.run(r.service, r.member, r.bucket, JSON.stringify(r.body)); });
  }

  serviceRollups(service: string, from: string, to: string): { member: string; bucket: string; body: any }[] {
    return (this.db.prepare("SELECT member, bucket, body FROM service_rollups WHERE service = ? AND bucket >= ? AND bucket < ? ORDER BY bucket").all(service, from, to) as Row[])
      .map((r) => ({ member: r.member, bucket: r.bucket, body: JSON.parse(r.body) }));
  }

  /** Bulletins, each once (by node, id and time: after a restart the ids start from 0 again, at other times). */
  addServiceBulletins(rows: ServiceBulletin[]): number {
    if (!rows.length) return 0;
    const received = this.stamp();
    const insert = this.db.prepare(`INSERT OR IGNORE INTO service_bulletins (service, member, node, bulletin_id, at, level, category, source, source_type, message, received_at, source_id, group_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let added = 0;
    this.inTransaction(() => { for (const b of rows) added += Number(insert.run(b.service, b.member, b.node, b.id, b.at, b.level, b.category, b.source, b.sourceType, b.message, received, b.sourceId ?? null, b.groupId ?? null).changes); });
    return added;
  }

  serviceBulletins(service: string, options: { from?: string; to?: string; level?: string; limit?: number } = {}): ServiceBulletin[] {
    const where = ["service = ?"], args: (string | number)[] = [service];
    if (options.from) { where.push("at >= ?"); args.push(options.from); }
    if (options.to) { where.push("at < ?"); args.push(options.to); }
    if (options.level) { where.push("level = ?"); args.push(options.level); }
    args.push(Math.min(1000, Math.max(1, options.limit ?? 200)));
    return (this.db.prepare(`SELECT * FROM service_bulletins WHERE ${where.join(" AND ")} ORDER BY at DESC, bulletin_id DESC LIMIT ?`).all(...args) as Row[])
      .map((r) => ({ service: r.service, member: r.member, node: r.node, id: r.bulletin_id, at: r.at, level: r.level ?? null, category: r.category ?? null, source: r.source ?? null, sourceType: r.source_type ?? null, message: r.message ?? null,
        ...(r.source_id ? { sourceId: r.source_id } : {}), ...(r.group_id ? { groupId: r.group_id } : {}) }));
  }

  /** S37 step 4: each member's NiFi process start times seen in samples of [from, to), with the first sample that showed each. */
  serviceProcessStarts(service: string, from: string, to: string): { member: string; startedAt: string; pid: number | null; firstSeen: string }[] {
    return (this.db.prepare(`SELECT member, json_extract(body, '$.process.startedAt') AS started, json_extract(body, '$.process.pid') AS pid, MIN(at) AS first_seen FROM service_samples
      WHERE service = ? AND at >= ? AND at < ? AND json_extract(body, '$.process.startedAt') IS NOT NULL GROUP BY member, started ORDER BY first_seen`).all(service, from, to) as Row[])
      .map((r) => ({ member: r.member, startedAt: String(r.started), pid: typeof r.pid === "number" ? r.pid : null, firstSeen: r.first_seen }));
  }

  /** S27: a member's certificates as of one reading, kept only when newer (by readAt) than what is there; only the newest reading stays. */
  putServiceCerts(service: string, member: string, readAt: string, rows: Omit<ServiceCert, "member" | "readAt">[]): boolean {
    const had = (this.db.prepare("SELECT MAX(read_at) AS r FROM service_certs WHERE service = ? AND member = ?").get(service, member) as Row | undefined)?.r as string | null | undefined;
    if (had && had >= readAt) return false;
    const insert = this.db.prepare("INSERT INTO service_certs (service, member, store, path, type, alias, chain, subject, issuer, not_before, not_after, read_at, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    this.inTransaction(() => {
      this.db.prepare("DELETE FROM service_certs WHERE service = ? AND member = ?").run(service, member);
      for (const c of rows) insert.run(service, member, c.store, c.path, c.type, c.alias, c.chain, c.subject, c.issuer, c.notBefore, c.notAfter, readAt, c.error);
    });
    return true;
  }

  // S41 step 3: the certificate library.
  private certVersionRows(cert?: string): CertVersion[] {
    const used = this.db.prepare("SELECT service, cert, version FROM service_cert_bindings ORDER BY service").all() as Row[];
    const rows = (cert === undefined ? this.db.prepare("SELECT * FROM nifi_cert_versions ORDER BY cert, version DESC").all() : this.db.prepare("SELECT * FROM nifi_cert_versions WHERE cert = ? ORDER BY version DESC").all(cert)) as Row[];
    return rows.map((r) => ({
      cert: r.cert, version: r.version, subject: r.subject, san: JSON.parse(r.san), issuer: r.issuer, notBefore: r.not_before, notAfter: r.not_after, eku: parse(r.eku),
      sha256: r.sha256, keystoreType: r.keystore_type, truststoreType: r.truststore_type, trusted: r.trusted, uploadedAt: r.uploaded_at, uploadedBy: r.uploaded_by,
      usedBy: used.filter((u) => u.cert === r.cert && u.version === r.version).map((u) => u.service),
    }));
  }

  nifiCerts(): NifiCert[] {
    const versions = this.certVersionRows();
    return (this.db.prepare("SELECT * FROM nifi_certs ORDER BY name").all() as Row[]).map((r) => ({
      id: r.id, name: r.name, ownService: r.own_service ?? null, createdAt: r.created_at, createdBy: r.created_by, versions: versions.filter((v) => v.cert === r.id),
    }));
  }

  nifiCert(id: string): NifiCert | undefined { return this.nifiCerts().find((c) => c.id === id); }

  private insertCertVersion(cert: string, v: NewCertVersion, actor: Actor, at: string): number {
    if (this.db.prepare("SELECT 1 FROM nifi_cert_versions WHERE cert = ? AND sha256 = ?").get(cert, v.sha256)) throw new StoreError("cert/duplicate", "This certificate is already a version of this entry.");
    const version = ((this.db.prepare("SELECT MAX(version) AS v FROM nifi_cert_versions WHERE cert = ?").get(cert) as Row).v ?? 0) + 1;
    this.db.prepare(`INSERT INTO nifi_cert_versions (cert, version, subject, san, issuer, not_before, not_after, eku, sha256, keystore_type, truststore_type, trusted, sealed, uploaded_at, uploaded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(cert, version, v.subject, JSON.stringify(v.san), v.issuer, v.notBefore, v.notAfter, v.eku && JSON.stringify(v.eku), v.sha256, v.keystoreType, v.truststoreType, v.trusted, v.sealed, at, actor.id);
    this.insertAudit(actor, "cert.version-added", `${cert}#${version}`, { subject: v.subject, notAfter: v.notAfter });
    return version;
  }

  /** A new entry (a name, or one service's own certificate) with its first version. */
  addNifiCert(name: string, ownService: string | null, v: NewCertVersion, actor: Actor): { cert: string; version: number } {
    if (!/^[A-Za-z0-9][A-Za-z0-9._ ()-]{0,63}$/.test(name)) throw new StoreError("cert/name", "The name is 1 to 64 letters, digits, spaces, dots, dashes, underscores or parentheses.");
    if (this.db.prepare("SELECT 1 FROM nifi_certs WHERE name = ?").get(name)) throw new StoreError("cert/name-taken", `A certificate named ${name} exists: upload to it as a new version.`);
    const id = `nc_${randomBytes(5).toString("hex")}`, at = this.now().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO nifi_certs (id, name, own_service, created_at, created_by) VALUES (?, ?, ?, ?, ?)").run(id, name, ownService, at, actor.id);
      const version = this.insertCertVersion(id, v, actor, at);
      this.db.exec("COMMIT");
      return { cert: id, version };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  addNifiCertVersion(cert: string, v: NewCertVersion, actor: Actor): number {
    if (!this.db.prepare("SELECT 1 FROM nifi_certs WHERE id = ?").get(cert)) throw new StoreError("cert/unknown", "No such certificate.");
    return this.insertCertVersion(cert, v, actor, this.now().toISOString());
  }

  /** The sealed files, passwords and PEM of a version: for the rollout steps only, never for a response. */
  nifiCertSealed(cert: string, version: number): string | undefined {
    return (this.db.prepare("SELECT sealed FROM nifi_cert_versions WHERE cert = ? AND version = ?").get(cert, version) as Row | undefined)?.sealed;
  }

  /** Removes a version no service uses; the entry goes with its last version. */
  removeNifiCertVersion(cert: string, version: number, actor: Actor) {
    const v = this.certVersionRows(cert).find((x) => x.version === version);
    if (!v) throw new StoreError("cert/unknown", "No such certificate version.");
    if (v.usedBy.length) throw new StoreError("cert/in-use", `Version ${version} is used by ${v.usedBy.join(", ")}.`, v.usedBy);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM nifi_cert_versions WHERE cert = ? AND version = ?").run(cert, version);
      if (!this.db.prepare("SELECT 1 FROM nifi_cert_versions WHERE cert = ?").get(cert)) this.db.prepare("DELETE FROM nifi_certs WHERE id = ?").run(cert);
      this.insertAudit(actor, "cert.version-removed", `${cert}#${version}`, { subject: v.subject });
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  serviceCertBindings(): CertBinding[] {
    return (this.db.prepare("SELECT * FROM service_cert_bindings ORDER BY service").all() as Row[]).map((r) => ({ service: r.service, cert: r.cert, version: r.version, boundAt: r.bound_at, boundBy: r.bound_by }));
  }

  bindServiceCert(service: string, cert: string, version: number, actor: Actor) {
    if (!this.db.prepare("SELECT 1 FROM nifi_cert_versions WHERE cert = ? AND version = ?").get(cert, version)) throw new StoreError("cert/unknown", "No such certificate version.");
    this.db.prepare("INSERT OR REPLACE INTO service_cert_bindings (service, cert, version, bound_at, bound_by) VALUES (?, ?, ?, ?, ?)").run(service, cert, version, this.now().toISOString(), actor.id);
    this.insertAudit(actor, "cert.bound", service, { cert, version });
  }

  unbindServiceCert(service: string, actor: Actor) {
    this.db.prepare("DELETE FROM service_cert_bindings WHERE service = ?").run(service);
    this.insertAudit(actor, "cert.unbound", service, {});
  }

  /** S41 step 4b: services whose keystore is in no library version ("own certificate"), with the keystore's sha256
   *  (null: the nodes have different keystores). */
  serviceCertOwnMarks(): { service: string; sha256: string | null; markedAt: string }[] {
    return (this.db.prepare("SELECT * FROM service_cert_own ORDER BY service").all() as Row[]).map((r) => ({ service: r.service, sha256: r.sha256 ?? null, markedAt: r.marked_at }));
  }

  /** Where a service's certificate comes from now, as its kept keystore says: a library version, or none of them
   *  (own: the sha256). Only a difference is written and audited. */
  setServiceCertSource(service: string, to: { cert: string; version: number } | { own: string | null }, actor: Actor): boolean {
    const bound = this.db.prepare("SELECT cert, version FROM service_cert_bindings WHERE service = ?").get(service) as Row | undefined;
    const own = this.db.prepare("SELECT sha256 FROM service_cert_own WHERE service = ?").get(service) as Row | undefined;
    if ("cert" in to) {
      if (bound?.cert === to.cert && bound.version === to.version && !own) return false;
      this.inTransaction(() => {
        this.db.prepare("DELETE FROM service_cert_own WHERE service = ?").run(service);
        this.bindServiceCert(service, to.cert, to.version, actor);
      });
      return true;
    }
    if (!bound && own && (own.sha256 ?? null) === to.own) return false;
    this.inTransaction(() => {
      if (bound) this.unbindServiceCert(service, actor);
      this.db.prepare("INSERT OR REPLACE INTO service_cert_own (service, sha256, marked_at) VALUES (?, ?, ?)").run(service, to.own, this.now().toISOString());
      this.insertAudit(actor, "cert.own", service, { sha256: to.own });
    });
    return true;
  }

  /** Called after what a service's files should be has changed (a change applied them, a file adopted, the stores read):
   *  the certificate binding follows the keystore (S41 step 4b). Set by the app; a failure here fails nothing. */
  onKeptFilesChanged: ((service: string) => void) | null = null;
  private keptFilesChanged(service: string) {
    try { this.onKeptFilesChanged?.(service); } catch (error) { console.error("certificate binding:", error); }
  }

  /**
   * S41 step 4b: a service taken over before the stores were read gets them from a new read: a revision with the
   * keystore and truststore added (nothing else changed), and those files kept as what each member should have.
   */
  addServiceStoreFiles(service: string, r: { base: number; body: ServiceConfigBody; files: { member: string; file: string; path: string; sha256: string }[] }, actor: Actor): number {
    const revision = this.inTransaction(() => {
      const latest = (this.db.prepare("SELECT MAX(revision) AS n FROM service_configs WHERE service = ?").get(service) as Row).n as number | null;
      if (latest !== r.base) throw new StoreError("config-read/stale", `The configuration of ${service} is at revision ${latest} now: read again.`);
      const at = this.stamp(), next = latest + 1;
      this.db.prepare("INSERT INTO service_configs (service, revision, body, source, saved_at, saved_by, via, note, base, findings) VALUES (?, ?, ?, 'read', ?, ?, ?, ?, ?, NULL)")
        .run(service, next, JSON.stringify(r.body), at, actor.id, actor.via, "Key and trust stores read from the hosts", latest);
      const upsert = this.db.prepare(`INSERT INTO service_member_files (service, member, file, path, expected_sha256, revision, applied_at, change, actual_sha256, actual_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
        ON CONFLICT (service, member, file) DO UPDATE SET path = excluded.path, expected_sha256 = excluded.expected_sha256, revision = excluded.revision, applied_at = excluded.applied_at, change = NULL, actual_sha256 = excluded.actual_sha256, actual_at = excluded.actual_at`);
      for (const f of r.files) upsert.run(service, f.member, f.file, f.path, f.sha256, next, at, f.sha256, at);
      this.insertServiceEvent({ service, member: null, at, kind: "config-saved", detail: { text: `Configuration revision ${next} saved: key and trust stores read from the hosts`, by: actor.id, revision: next } });
      this.insertAudit(actor, "service.config-stores-read", `${service}#${next}`, { files: r.files.map((f) => `${f.member} ${f.file} ${f.sha256.slice(0, 12)}`) });
      return next;
    });
    this.keptFilesChanged(service);
    return revision;
  }

  serviceCerts(service: string): ServiceCert[] {
    return (this.db.prepare("SELECT * FROM service_certs WHERE service = ? ORDER BY member, store, alias, chain").all(service) as Row[]).map((r) => ({
      member: r.member, store: r.store, path: r.path ?? null, type: r.type ?? null, alias: r.alias ?? null, chain: r.chain ?? null, subject: r.subject ?? null, issuer: r.issuer ?? null,
      notBefore: r.not_before ?? null, notAfter: r.not_after ?? null, readAt: r.read_at, error: r.error ?? null,
    }));
  }

  /** §15.3 retention: raw samples and bulletins before one time, rollups before another. */
  pruneServiceData(samplesBefore: string, rollupsBefore: string): { samples: number; bulletins: number; rollups: number; logCounts: number; logPatterns: number } {
    const out = { samples: 0, bulletins: 0, rollups: 0, logCounts: 0, logPatterns: 0 };
    this.inTransaction(() => {
      out.samples = Number(this.db.prepare("DELETE FROM service_samples WHERE at < ?").run(samplesBefore).changes);
      out.bulletins = Number(this.db.prepare("DELETE FROM service_bulletins WHERE at < ?").run(samplesBefore).changes);
      out.rollups = Number(this.db.prepare("DELETE FROM service_rollups WHERE bucket < ?").run(rollupsBefore).changes);
      // Phase 2 step 4: the log summary's 5-minute counts as long as the raw samples, its patterns as long as the rollups.
      out.logCounts = Number(this.db.prepare("DELETE FROM service_log_counts WHERE bucket < ?").run(samplesBefore).changes);
      out.logPatterns = Number(this.db.prepare("DELETE FROM service_log_patterns WHERE last_at < ?").run(rollupsBefore).changes);
    });
    return out;
  }

  // pages-rethink §10.2 step 1: flow counts and topology snapshots.

  /** Adds flow counts; a sample's row replaces what the bucket had, NiFi's history only fills buckets that have none. */
  putFlowCounts(rows: FlowCountRow[]) {
    if (!rows.length) return;
    const replace = this.db.prepare(`INSERT INTO service_flow_counts (service, bucket, kind, ref, name, flowfiles_in, flowfiles_out, bytes_in, bytes_out, transferred, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (service, kind, ref, bucket) DO UPDATE SET name = excluded.name, flowfiles_in = excluded.flowfiles_in,
        flowfiles_out = excluded.flowfiles_out, bytes_in = excluded.bytes_in, bytes_out = excluded.bytes_out, transferred = excluded.transferred, source = excluded.source`);
    const fill = this.db.prepare(`INSERT OR IGNORE INTO service_flow_counts (service, bucket, kind, ref, name, flowfiles_in, flowfiles_out, bytes_in, bytes_out, transferred, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.inTransaction(() => {
      for (const r of rows) (r.source === "sample" ? replace : fill).run(r.service, r.bucket, r.kind, r.ref, r.name, r.flowfilesIn, r.flowfilesOut, r.bytesIn, r.bytesOut, r.transferred ?? 0, r.source);
    });
  }

  flowCounts(service: string, from: string, to: string): FlowCountRow[] {
    return (this.db.prepare("SELECT * FROM service_flow_counts WHERE service = ? AND bucket >= ? AND bucket < ? ORDER BY bucket, kind, ref").all(service, from, to) as Row[]).map((r) => ({
      service: r.service, bucket: r.bucket, kind: r.kind, ref: r.ref, name: r.name, flowfilesIn: r.flowfiles_in, flowfilesOut: r.flowfiles_out,
      bytesIn: r.bytes_in, bytesOut: r.bytes_out, transferred: r.transferred ?? 0, source: r.source,
    }));
  }

  /** Per kind and ref since a time: the sums, how many buckets, the first and the last bucket. */
  flowCountTotals(service: string, since: string): { kind: string; ref: string; name: string; flowfilesIn: number; flowfilesOut: number; transferred: number; buckets: number; first: string; last: string }[] {
    return (this.db.prepare(`SELECT kind, ref, MAX(name) AS name, SUM(flowfiles_in) AS fin, SUM(flowfiles_out) AS fout, SUM(transferred) AS moved, COUNT(*) AS n, MIN(bucket) AS first, MAX(bucket) AS last
      FROM service_flow_counts WHERE service = ? AND bucket >= ? GROUP BY kind, ref ORDER BY kind, ref`).all(service, since) as Row[])
      .map((r) => ({ kind: r.kind, ref: r.ref, name: r.name, flowfilesIn: r.fin, flowfilesOut: r.fout, transferred: r.moved ?? 0, buckets: r.n, first: r.first, last: r.last }));
  }

  hasFlowCounts(service: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM service_flow_counts WHERE service = ? LIMIT 1").get(service));
  }

  /** Keeps a topology snapshot when its hash differs from the newest one; true when it was added. */
  putTopology(service: string, takenAt: string, hash: string, body: unknown): boolean {
    const last = this.latestTopology(service);
    if (last && (last.hash === hash || last.takenAt >= takenAt)) return false;
    this.db.prepare("INSERT OR IGNORE INTO service_topology (service, taken_at, hash, body) VALUES (?, ?, ?, ?)").run(service, takenAt, hash, JSON.stringify(body));
    return true;
  }

  latestTopology(service: string, at?: string): { takenAt: string; hash: string; body: unknown } | undefined {
    const r = (at
      ? this.db.prepare("SELECT * FROM service_topology WHERE service = ? AND taken_at <= ? ORDER BY taken_at DESC LIMIT 1").get(service, at)
      : this.db.prepare("SELECT * FROM service_topology WHERE service = ? ORDER BY taken_at DESC LIMIT 1").get(service)) as Row | undefined;
    return r ? { takenAt: r.taken_at, hash: r.hash, body: JSON.parse(r.body) } : undefined;
  }

  topologies(service: string, since: string): { takenAt: string; hash: string }[] {
    return (this.db.prepare("SELECT taken_at, hash FROM service_topology WHERE service = ? AND taken_at >= ? ORDER BY taken_at").all(service, since) as Row[])
      .map((r) => ({ takenAt: r.taken_at, hash: r.hash }));
  }

  /** Step 1 retention (30 days): counts before a time; topology snapshots before it except each service's newest. */
  pruneFlowData(before: string): { counts: number; topologies: number } {
    const out = { counts: 0, topologies: 0 };
    this.inTransaction(() => {
      out.counts = Number(this.db.prepare("DELETE FROM service_flow_counts WHERE bucket < ?").run(before).changes);
      out.topologies = Number(this.db.prepare(`DELETE FROM service_topology WHERE taken_at < ?
        AND taken_at < (SELECT MAX(taken_at) FROM service_topology t WHERE t.service = service_topology.service)`).run(before).changes);
    });
    return out;
  }

  // Phase 2 step 4 (§15.3): the WARN/ERROR summary of each member's nifi-app.log, by pattern (level, logger, message
  // template, exception), with the first and the newest sample (cut and with secrets hidden by the executor), and
  // the counts per 5-minute bucket for the rules.

  /** Adds one sample's patterns: counts summed, the first sample kept, the newest replaced. */
  addLogPatterns(service: string, member: string, rows: LogPatternIn[]) {
    if (!rows.length) return;
    const upsert = this.db.prepare(`INSERT INTO service_log_patterns (service, member, pattern, level, logger, template, exception, first_at, last_at, count, first_sample, last_sample)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      ON CONFLICT (service, member, pattern) DO UPDATE SET count = count + ?10, last_at = MAX(last_at, ?9), last_sample = CASE WHEN ?9 >= last_at THEN ?12 ELSE last_sample END,
        first_at = MIN(first_at, ?8)`);
    const count = this.db.prepare(`INSERT INTO service_log_counts (service, member, pattern, bucket, count) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (service, member, pattern, bucket) DO UPDATE SET count = count + excluded.count`);
    this.inTransaction(() => {
      for (const r of rows) {
        upsert.run(service, member, r.pattern, r.level, r.logger, r.template, r.exception, r.firstAt, r.lastAt, r.count, r.first, r.last);
        count.run(service, member, r.pattern, r.bucket, r.count);
      }
    });
  }

  /** A service's patterns seen since a time, the most frequent in that period first (count: since then, total: ever). */
  serviceLogPatterns(service: string, options: { since?: string; member?: string; limit?: number } = {}): LogPattern[] {
    const since = options.since ?? "";
    return (this.db.prepare(`SELECT p.*, COALESCE((SELECT SUM(c.count) FROM service_log_counts c WHERE c.service = p.service AND c.member = p.member AND c.pattern = p.pattern AND c.bucket >= ?2), 0) AS recent
      FROM service_log_patterns p WHERE p.service = ?1 AND p.last_at >= ?2 AND (?3 IS NULL OR p.member = ?3) ORDER BY recent DESC, p.last_at DESC LIMIT ?4`)
      .all(service, since, options.member ?? null, Math.min(1000, Math.max(1, options.limit ?? 200))) as Row[]).map((r) => ({
      member: r.member, pattern: r.pattern, level: r.level, logger: r.logger ?? null, template: r.template, exception: r.exception ?? null,
      firstAt: r.first_at, lastAt: r.last_at, total: r.count, count: Number(r.recent), firstSample: r.first_sample ?? null, lastSample: r.last_sample ?? null,
    }));
  }

  /** The 5-minute counts of a service's patterns from a bucket on, with what each pattern is (for the rules). */
  serviceLogCounts(service: string, fromBucket: string): { member: string; pattern: string; bucket: string; count: number; level: string; logger: string | null; template: string; exception: string | null }[] {
    return (this.db.prepare(`SELECT c.member, c.pattern, c.bucket, c.count, p.level, p.logger, p.template, p.exception FROM service_log_counts c
      JOIN service_log_patterns p ON p.service = c.service AND p.member = c.member AND p.pattern = c.pattern WHERE c.service = ? AND c.bucket >= ? ORDER BY c.bucket`)
      .all(service, fromBucket) as Row[]).map((r) => ({ member: r.member, pattern: r.pattern, bucket: r.bucket, count: Number(r.count), level: r.level, logger: r.logger ?? null, template: r.template, exception: r.exception ?? null }));
  }

  // Phase 2 step 3 (§15.3): alerts (one open per service, member and rule; resolved when the rule no longer holds), the
  // event timeline, the facts the timeline compares with (start time, version, connection), the threshold overrides.
  // A service-wide alert has the member "*"; its events have no member.

  /** Alerts newest first (open ones before resolved ones): of one service or all, open, resolved or both. */
  serviceAlerts(options: { service?: string; state?: "open" | "resolved"; since?: string; limit?: number } = {}): ServiceAlert[] {
    const where = ["1 = 1"], args: (string | number)[] = [];
    if (options.service) { where.push("service = ?"); args.push(options.service); }
    if (options.state) { where.push("state = ?"); args.push(options.state); }
    if (options.since) { where.push("(state = 'open' OR resolved_at >= ?)"); args.push(options.since); }
    args.push(Math.min(1000, Math.max(1, options.limit ?? 200)));
    return (this.db.prepare(`SELECT * FROM service_alerts WHERE ${where.join(" AND ")} ORDER BY state = 'open' DESC, COALESCE(resolved_at, opened_at) DESC, id DESC LIMIT ?`).all(...args) as Row[]).map(toAlert);
  }

  /** Opens an alert with its timeline event; none when one is open already for the same service, member and rule. */
  openServiceAlert(a: { service: string; member: string; rule: string; level: AlertLevel; detail: Record<string, unknown> }, at: string, event: Record<string, unknown>, kind = "alert-opened"): number | undefined {
    return this.inTransaction(() => {
      const r = this.db.prepare("INSERT OR IGNORE INTO service_alerts (service, member, rule, level, state, opened_at, detail, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?, ?)")
        .run(a.service, a.member, a.rule, a.level, at, JSON.stringify(a.detail), at);
      if (!Number(r.changes)) return undefined;
      const id = Number(r.lastInsertRowid);
      this.insertServiceEvent({ service: a.service, member: a.member === "*" ? null : a.member, at, kind, detail: { ...event, alert: id, rule: a.rule, level: a.level } });
      return id;
    });
  }

  /** An open alert's new level and detail; a new level also goes on the timeline. */
  updateServiceAlert(id: number, level: AlertLevel, detail: Record<string, unknown>, at: string, event: Record<string, unknown>) {
    this.inTransaction(() => {
      const was = this.db.prepare("SELECT * FROM service_alerts WHERE id = ? AND state = 'open'").get(id) as Row | undefined;
      if (!was) return;
      this.db.prepare("UPDATE service_alerts SET level = ?, detail = ?, updated_at = ? WHERE id = ?").run(level, JSON.stringify(detail), at, id);
      if (was.level !== level) this.insertServiceEvent({ service: was.service, member: was.member === "*" ? null : was.member, at, kind: "alert-changed", detail: { ...event, alert: id, rule: was.rule, level, was: was.level } });
    });
  }

  resolveServiceAlert(id: number, at: string, event: Record<string, unknown>, kind = "alert-resolved") {
    this.inTransaction(() => {
      const was = this.db.prepare("SELECT * FROM service_alerts WHERE id = ? AND state = 'open'").get(id) as Row | undefined;
      if (!was) return;
      this.db.prepare("UPDATE service_alerts SET state = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ?").run(at, at, id);
      this.insertServiceEvent({ service: was.service, member: was.member === "*" ? null : was.member, at, kind, detail: { ...event, alert: id, rule: was.rule, level: was.level } });
    });
  }

  addServiceEvent(e: Omit<ServiceEvent, "id">) { this.insertServiceEvent(e); }

  private insertServiceEvent(e: Omit<ServiceEvent, "id">) {
    this.db.prepare("INSERT INTO service_events (service, member, at, kind, detail) VALUES (?, ?, ?, ?, ?)").run(e.service, e.member, e.at, e.kind, JSON.stringify(e.detail ?? {}));
  }

  /** A service's timeline, newest first. */
  serviceEvents(service: string, options: { from?: string; to?: string; kind?: string; limit?: number } = {}): ServiceEvent[] {
    const where = ["service = ?"], args: (string | number)[] = [service];
    if (options.from) { where.push("at >= ?"); args.push(options.from); }
    if (options.to) { where.push("at < ?"); args.push(options.to); }
    if (options.kind) { where.push("kind = ?"); args.push(options.kind); }
    args.push(Math.min(1000, Math.max(1, options.limit ?? 200)));
    return (this.db.prepare(`SELECT * FROM service_events WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`).all(...args) as Row[])
      .map((r) => ({ id: r.id, service: r.service, member: r.member ?? null, at: r.at, kind: r.kind, detail: parse(r.detail) ?? {} }));
  }

  /** What the rules saw last of each member (start time, version, connection), by "member\0key": to tell what changed. */
  serviceFacts(service: string): Map<string, string | null> {
    return new Map((this.db.prepare("SELECT member, key, value FROM service_facts WHERE service = ?").all(service) as Row[]).map((r) => [`${r.member}\0${r.key}`, r.value ?? null]));
  }

  setServiceFact(service: string, member: string, key: string, value: string | null) {
    this.db.prepare("INSERT OR REPLACE INTO service_facts (service, member, key, value, at) VALUES (?, ?, ?, ?, ?)").run(service, member, key, value, this.stamp());
  }

  /** Sets (or with null clears) the nginx address of a standalone instance or cluster: audited, on the timeline. */
  setServiceNginxUrl(service: string, url: string | null, actor: Actor) {
    this.inTransaction(() => {
      const was = (this.db.prepare("SELECT nginx_url FROM service_standalones WHERE id = ?1 AND removed_at IS NULL UNION ALL SELECT nginx_url FROM service_clusters WHERE id = ?1 AND removed_at IS NULL").get(service) as Row | undefined);
      if (!was) throw new StoreError("service/unknown", `No standalone instance or cluster ${service}.`);
      for (const table of ["service_standalones", "service_clusters"]) this.db.prepare(`UPDATE ${table} SET nginx_url = ?, nginx_check = NULL WHERE id = ? AND removed_at IS NULL`).run(url, service);
      this.insertAudit(actor, "service.nginx-url", service, { from: was.nginx_url ?? null, to: url });
      this.insertServiceEvent({ service, member: null, at: this.stamp(), kind: "nginx-url", detail: { text: url ? `nginx address set to ${url}` : "nginx address removed", by: actor.id } });
    });
  }

  /** The last check of a service's nginx address (GET /flow/about through it). */
  setServiceNginxCheck(service: string, check: NginxCheck) {
    for (const table of ["service_standalones", "service_clusters"]) this.db.prepare(`UPDATE ${table} SET nginx_check = ? WHERE id = ? AND removed_at IS NULL`).run(JSON.stringify(check), service);
  }

  /** Records one generation and publication of the nifi-ops graph (services/graph.ts). */
  addGraphRun(run: Omit<GraphRun, "id">): number {
    return Number(this.db.prepare("INSERT INTO service_graph_runs (at, by, reason, graph, services, state, message, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(run.at, run.by, run.reason, run.graph, JSON.stringify(run.services), run.state, run.message, JSON.stringify(run.detail)).lastInsertRowid);
  }

  graphRuns(limit = 20): GraphRun[] {
    return (this.db.prepare("SELECT * FROM service_graph_runs ORDER BY id DESC LIMIT ?").all(limit) as Row[])
      .map((r) => ({ id: r.id, at: r.at, by: r.by, reason: r.reason, graph: r.graph ?? null, services: JSON.parse(r.services), state: r.state, message: r.message, detail: parse(r.detail) ?? {} }));
  }

  /** A service's threshold overrides (the profile's defaults apply to the rest). */
  serviceThresholds(service: string): Record<string, number> {
    const r = this.db.prepare("SELECT thresholds FROM service_standalones WHERE id = ?1 AND removed_at IS NULL UNION ALL SELECT thresholds FROM service_clusters WHERE id = ?1 AND removed_at IS NULL").get(service) as Row | undefined;
    return parse(r?.thresholds ?? null) ?? {};
  }

  /** Replaces a service's threshold overrides (none: the defaults), audited and on the timeline. */
  setServiceThresholds(service: string, overrides: Record<string, number>, actor: Actor) {
    this.inTransaction(() => {
      const was = this.serviceThresholds(service);
      const value = Object.keys(overrides).length ? JSON.stringify(overrides) : null;
      const changed = Number(this.db.prepare("UPDATE service_standalones SET thresholds = ? WHERE id = ? AND removed_at IS NULL").run(value, service).changes)
        + Number(this.db.prepare("UPDATE service_clusters SET thresholds = ? WHERE id = ? AND removed_at IS NULL").run(value, service).changes);
      if (!changed) throw new StoreError("service/unknown", `No standalone instance or cluster ${service}.`);
      this.insertAudit(actor, "service.thresholds", service, { from: was, to: overrides });
      const text = Object.keys(overrides).length ? `Alert thresholds set: ${Object.entries(overrides).map(([k, v]) => `${k} ${v}`).join(", ")}` : "Alert thresholds back to the profile's defaults";
      this.insertServiceEvent({ service, member: null, at: this.stamp(), kind: "thresholds", detail: { text, by: actor.id } });
    });
  }

  // pages-rethink §10.2.4 step 2: the business model v2 (flow_models), the businesses (flows, flow_segments) and their
  // history (flow_changes). services/flowmodel.ts decides; these only read and write.

  /** A service's newest model (or a given revision). */
  flowModel(service: string, revision?: number): StoredFlowModel | null {
    const r = (revision === undefined
      ? this.db.prepare("SELECT * FROM flow_models WHERE service = ? ORDER BY revision DESC LIMIT 1").get(service)
      : this.db.prepare("SELECT * FROM flow_models WHERE service = ? AND revision = ?").get(service, revision)) as Row | undefined;
    return r ? toFlowModel(r) : null;
  }

  /** Every service's newest model. */
  flowModels(): StoredFlowModel[] {
    return (this.db.prepare("SELECT m.* FROM flow_models m WHERE revision = (SELECT MAX(revision) FROM flow_models x WHERE x.service = m.service) ORDER BY service").all() as Row[]).map(toFlowModel);
  }

  /** Adds the next revision over `base` (0: none yet); another publish in between is refused. Call inside flowTransaction. */
  insertFlowModel(service: string, base: number, model: ModelV2, source: "ai" | "e2e_trace" | "migrated" | "register", actor: Actor, gate: unknown, topologyFp: string | null = null): number {
    const was = (this.db.prepare("SELECT MAX(revision) AS r FROM flow_models WHERE service = ?").get(service) as Row | undefined)?.r ?? 0;
    if (was !== base) throw new StoreError("flow-model/stale", `${service}'s model is at revision ${was}, not ${base}: read it again (describe) and redo the draft on it.`);
    const revision = base + 1;
    this.db.prepare("INSERT INTO flow_models (service, revision, body, source, published_at, published_by, gate, topology_fp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(service, revision, JSON.stringify(model), source, this.stamp(), actor.id, JSON.stringify(gate), topologyFp);
    this.insertAudit(actor, "service.flow-model", service, { revision, source });
    return revision;
  }

  flowTransaction<T>(work: () => T): T { return this.inTransaction(work); }

  flow(id: string): FlowRecord | null {
    const r = this.db.prepare("SELECT * FROM flows WHERE id = ?").get(id) as Row | undefined;
    return r ? toFlow(r) : null;
  }

  /** The businesses with a segment in a service (or all of them). */
  flows(service?: string): FlowRecord[] {
    return (service
      ? this.db.prepare("SELECT * FROM flows WHERE id IN (SELECT flow FROM flow_segments WHERE service = ?) ORDER BY created_at, rowid").all(service)
      : this.db.prepare("SELECT * FROM flows ORDER BY created_at, rowid").all()).map((r) => toFlow(r as Row));
  }

  /** Inserts or replaces a business row. */
  putFlow(f: FlowRecord) {
    this.db.prepare(`INSERT INTO flows (id, name, name_by, status, summary, reason, risks, pending, stuck_attention_s, stuck_failing_s, stuck_by, stuck_basis, created_at, confirmed_at, confirmed_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, name_by = excluded.name_by, status = excluded.status,
        summary = excluded.summary, reason = excluded.reason, risks = excluded.risks, pending = excluded.pending, stuck_attention_s = excluded.stuck_attention_s,
        stuck_failing_s = excluded.stuck_failing_s, stuck_by = excluded.stuck_by, stuck_basis = excluded.stuck_basis, confirmed_at = excluded.confirmed_at,
        confirmed_by = excluded.confirmed_by, updated_at = excluded.updated_at`)
      .run(f.id, f.name, f.nameBy, f.status, f.summary, f.reason, JSON.stringify(f.risks), f.pendings.length ? JSON.stringify(f.pendings) : null,
        f.stuck?.attentionS ?? null, f.stuck?.failingS ?? null, f.stuck?.by ?? null, f.stuck?.basis ?? null, f.createdAt, f.confirmedAt, f.confirmedBy, this.stamp());
  }

  deleteFlow(id: string) { this.db.prepare("DELETE FROM flows WHERE id = ?").run(id); }

  /** A business's segments in order (upstream first). */
  flowSegments(flow: string): { seq: number; service: string; segment: string }[] {
    return (this.db.prepare("SELECT seq, service, segment FROM flow_segments WHERE flow = ? ORDER BY seq").all(flow) as Row[]).map((r) => ({ seq: r.seq, service: r.service, segment: r.segment }));
  }

  /** Replaces a business's segments in one service, keeping the other services' (renumbered in the order given). */
  setFlowSegments(flow: string, ordered: { service: string; segment: string }[]) {
    this.db.prepare("DELETE FROM flow_segments WHERE flow = ?").run(flow);
    ordered.forEach((s, seq) => this.db.prepare("INSERT INTO flow_segments (flow, seq, service, segment) VALUES (?, ?, ?, ?)").run(flow, seq, s.service, s.segment));
  }

  addFlowChange(c: Omit<FlowChange, "id" | "at" | "op"> & { op?: string | null }) {
    this.db.prepare("INSERT INTO flow_changes (flow, service, at, by, kind, text, revision, verdict, op) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.flow, c.service, this.stamp(), c.by, c.kind, c.text, c.revision, c.verdict, c.op ?? this.flowOpId);
  }

  private flowOpId: string | null = null;
  /** S39 step 5 (§7.7 8): every flow_changes row written in `work` carries `op` (one registration action over several
   *  services reads as one). */
  flowOp<T>(op: string, work: () => T): T {
    const was = this.flowOpId;
    this.flowOpId = op;
    try { return work(); } finally { this.flowOpId = was; }
  }

  /** Newest first: a business's history, or a service's. */
  flowChanges(o: { flow?: string; service?: string; limit?: number }): FlowChange[] {
    const where = o.flow ? "flow = ?" : "service = ?";
    return (this.db.prepare(`SELECT * FROM flow_changes WHERE ${where} ORDER BY id DESC LIMIT ?`).all(o.flow ?? o.service ?? "", Math.min(500, o.limit ?? 50)) as Row[])
      .map((r) => ({ id: r.id, flow: r.flow ?? null, service: r.service, at: r.at, by: r.by, kind: r.kind, text: r.text, revision: r.revision ?? null, verdict: r.verdict ?? null, op: r.op ?? null }));
  }

  // S39 (business-registration §7.1): the registered groups. services/registration.ts decides; these only read and write.

  /** Every registered group of a service, or of one owner (a business or a module). */
  flowRegistrations(o: { service?: string; owner?: string } = {}): FlowRegistration[] {
    const where = [o.service !== undefined ? "service = ?" : "", o.owner !== undefined ? "owner = ?" : ""].filter(Boolean).join(" AND ");
    const args = [o.service, o.owner].filter((x): x is string => x !== undefined);
    return (this.db.prepare(`SELECT * FROM flow_registrations ${where ? `WHERE ${where}` : ""} ORDER BY registered_at, rowid`).all(...args) as Row[]).map((r) => ({
      owner: r.owner, role: r.role, service: r.service, groupId: r.group_id, groupName: r.group_name, groupPath: r.group_path ?? null,
      slice: r.slice, link: r.link ?? null, registeredBy: r.registered_by, registeredAt: r.registered_at,
    }));
  }

  /** Adds registered groups; one registered already (same service, group and slice) is refused. Call inside flowTransaction. */
  addFlowRegistrations(rows: Omit<FlowRegistration, "registeredAt">[]) {
    const at = this.stamp();
    const insert = this.db.prepare("INSERT INTO flow_registrations (owner, role, service, group_id, group_name, group_path, slice, link, registered_by, registered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const r of rows) {
      try { insert.run(r.owner, r.role, r.service, r.groupId, r.groupName, r.groupPath, r.slice, r.link, r.registeredBy, at); } catch (error) {
        if (/UNIQUE|constraint/i.test(String((error as Error).message))) throw new StoreError("flow-registrations/taken", `Group ${r.groupId} of ${r.service} is registered already.`);
        throw error;
      }
    }
  }

  /** Removes an owner's registrations of one group (every slice); true when there was one. */
  removeFlowRegistration(owner: string, service: string, group: string): boolean {
    return Number(this.db.prepare("DELETE FROM flow_registrations WHERE owner = ? AND service = ? AND group_id = ?").run(owner, service, group).changes) > 0;
  }

  /** Removes all of an owner's registrations; how many rows went. */
  removeFlowRegistrations(owner: string): number {
    return Number(this.db.prepare("DELETE FROM flow_registrations WHERE owner = ?").run(owner).changes);
  }

  // S39 (§7.9): registration drafts. A draft not touched for REGISTRATION_DRAFT_TTL_MS does not exist (read as gone at once,
  // deleted by pruneRegistrationDrafts).

  /** A new draft; from (S39 step 6) starts it as a copy of a registered business, whose changes its commit applies. */
  createRegistrationDraft(by: string, name: string | null = null, from?: { flow: string; groups: RegistrationDraftGroup[]; handoffs: RegistrationDraftHandoff[]; places: WorkerPlace[] }): RegistrationDraft {
    const id = `rgd_${randomBytes(6).toString("hex")}`;
    const at = this.stamp();
    const groups = from?.groups ?? [], handoffs = from?.handoffs ?? [], places = from?.places ?? [];
    this.db.prepare("INSERT INTO registration_drafts (id, created_by, name, groups, handoffs, preview, places, flow, created_at, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)")
      .run(id, by, name, JSON.stringify(groups), JSON.stringify(handoffs), JSON.stringify(places), from?.flow ?? null, at, at);
    return { id, createdBy: by, name, groups, handoffs, preview: null, places, flow: from?.flow ?? null, analysis: null, description: null, createdAt: at, updatedAt: at };
  }

  /** Saves (null clears) what the assistant understood of a draft; touches it. */
  setRegistrationDraftAnalysis(id: string, analysis: DraftAnalysis | null) {
    this.db.prepare("UPDATE registration_drafts SET analysis = ?, updated_at = ? WHERE id = ?").run(analysis === null ? null : JSON.stringify(analysis), this.stamp(), id);
  }

  /** Saves (null clears) the person's description of a draft's business; touches it. */
  setRegistrationDraftDescription(id: string, description: string | null) {
    this.db.prepare("UPDATE registration_drafts SET description = ?, updated_at = ? WHERE id = ?").run(description, this.stamp(), id);
  }

  registrationDraft(id: string): RegistrationDraft | null {
    const r = this.db.prepare("SELECT * FROM registration_drafts WHERE id = ? AND updated_at >= ?").get(id, new Date(this.now().getTime() - REGISTRATION_DRAFT_TTL_MS).toISOString()) as Row | undefined;
    return r ? { id: r.id, createdBy: r.created_by, name: r.name ?? null, groups: JSON.parse(r.groups), handoffs: JSON.parse(r.handoffs), preview: r.preview === null ? null : JSON.parse(r.preview),
      places: r.places ? JSON.parse(r.places) : [], flow: r.flow ?? null, analysis: r.analysis ? JSON.parse(r.analysis) : null, description: r.description ?? null, createdAt: r.created_at, updatedAt: r.updated_at } : null;
  }

  /** The open drafts that change one registered business, newest first (S39 step 8: the business page's "Confirm changes"). */
  registrationDraftsOf(flow: string): RegistrationDraft[] {
    const rows = this.db.prepare("SELECT id FROM registration_drafts WHERE flow = ? AND updated_at >= ? ORDER BY updated_at DESC").all(flow, new Date(this.now().getTime() - REGISTRATION_DRAFT_TTL_MS).toISOString()) as Row[];
    return rows.map((r) => this.registrationDraft(r.id)).filter((d): d is RegistrationDraft => d !== null);
  }

  /** Saves a draft's name, groups and hand-overs, its worker places and the last preview when given (preview null clears
   *  it); touches it. */
  putRegistrationDraft(d: Pick<RegistrationDraft, "id" | "name" | "groups" | "handoffs"> & { preview?: unknown; places?: WorkerPlace[] }) {
    const withPreview = d.preview !== undefined, withPlaces = d.places !== undefined;
    this.db.prepare(`UPDATE registration_drafts SET name = ?, groups = ?, handoffs = ?, ${withPreview ? "preview = ?, " : ""}${withPlaces ? "places = ?, " : ""}updated_at = ? WHERE id = ?`)
      .run(...[d.name, JSON.stringify(d.groups), JSON.stringify(d.handoffs), ...(withPreview ? [d.preview === null ? null : JSON.stringify(d.preview)] : []),
        ...(withPlaces ? [JSON.stringify(d.places)] : []), this.stamp(), d.id] as (string | null)[]);
  }

  // S39 step 4 (§7.8 6): worker places of a registered business.
  workerPlaces(flow: string): WorkerPlace[] {
    return (this.db.prepare("SELECT * FROM worker_places WHERE flow = ? ORDER BY placed_at, schedule, worker_name").all(flow) as Row[]).map((r) => ({
      schedule: r.schedule, worker: r.worker_name, service: r.service ?? null, group: r.group_id ?? null, quote: r.quote, placedBy: r.placed_by, placedAt: r.placed_at,
    }));
  }

  /** Puts (or replaces) where a worker runs; place null removes it. Call inside flowTransaction with the change row. */
  setWorkerPlace(flow: string, schedule: string, worker: string, place: Omit<WorkerPlace, "schedule" | "worker"> | null) {
    this.db.prepare("DELETE FROM worker_places WHERE flow = ? AND schedule = ? AND worker_name = ?").run(flow, schedule, worker);
    if (place) this.db.prepare("INSERT INTO worker_places (flow, schedule, worker_name, service, group_id, quote, placed_by, placed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(flow, schedule, worker, place.service, place.group, place.quote, place.placedBy, place.placedAt);
  }

  /** Deletes the drafts nobody touched for a day; how many went. */
  pruneRegistrationDrafts(): number {
    return Number(this.db.prepare("DELETE FROM registration_drafts WHERE updated_at < ?").run(new Date(this.now().getTime() - REGISTRATION_DRAFT_TTL_MS).toISOString()).changes);
  }

  sharedModule(id: string): SharedModule | null {
    const r = this.db.prepare("SELECT * FROM shared_modules WHERE id = ?").get(id) as Row | undefined;
    return r ? sharedModuleOf(r) : null;
  }

  sharedModules(): SharedModule[] {
    return (this.db.prepare("SELECT * FROM shared_modules ORDER BY created_at, id").all() as Row[]).map(sharedModuleOf);
  }

  /** Adds a shared module or changes its name and endpoints (who made it and when stay). Call inside flowTransaction. */
  putSharedModule(m: { id: string; name: string; createdBy: string; entries: unknown[]; exits: unknown[] }) {
    const at = this.stamp();
    this.db.prepare(`INSERT INTO shared_modules (id, name, created_by, created_at, updated_at, entries, exits) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at, entries = excluded.entries, exits = excluded.exits`)
      .run(m.id, m.name, m.createdBy, at, at, JSON.stringify(m.entries), JSON.stringify(m.exits));
  }

  deleteSharedModule(id: string) { this.db.prepare("DELETE FROM shared_modules WHERE id = ?").run(id); }

  /** Puts (or replaces, by id) a told hand-over of a business. Call inside flowTransaction. */
  putFlowHandoff(flow: string, h: RegistrationDraftHandoff) {
    const to = "system" in h.to ? { service: null, group: null, system: h.to.system } : { service: h.to.service, group: h.to.group, system: null };
    this.db.prepare(`INSERT INTO flow_handoffs (id, flow, from_service, from_group, from_component, from_relationship, to_service, to_group, to_system, quote, declared_by, declared_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET from_service = excluded.from_service, from_group = excluded.from_group,
        from_component = excluded.from_component, from_relationship = excluded.from_relationship, to_service = excluded.to_service, to_group = excluded.to_group,
        to_system = excluded.to_system, quote = excluded.quote, declared_by = excluded.declared_by, declared_at = excluded.declared_at`)
      .run(h.id, flow, h.from.service, h.from.group, h.from.component, h.from.relationship ?? null, to.service, to.group, to.system, h.quote, h.declaredBy, h.declaredAt);
  }

  deleteFlowHandoff(id: string): boolean { return Number(this.db.prepare("DELETE FROM flow_handoffs WHERE id = ?").run(id).changes) > 0; }

  deleteRegistrationDraft(id: string) { this.db.prepare("DELETE FROM registration_drafts WHERE id = ?").run(id); }

  /** A business's told hand-overs (§7.3), in the draft's shape. */
  flowHandoffs(flow: string): RegistrationDraftHandoff[] {
    return (this.db.prepare("SELECT * FROM flow_handoffs WHERE flow = ? ORDER BY declared_at, id").all(flow) as Row[]).map((r) => ({
      id: r.id,
      from: { service: r.from_service, group: r.from_group, component: r.from_component, ...(r.from_relationship ? { relationship: r.from_relationship } : {}) },
      to: r.to_system ? { system: r.to_system } : { service: r.to_service, group: r.to_group },
      quote: r.quote, declaredBy: r.declared_by, declaredAt: r.declared_at,
    }));
  }

  /** Step 3b: an anomaly seen (again). Opens one, or adds `count` to the open one and moves its last time, light and detail. */
  noteFlowAnomaly(a: { flow: string; service: string; ref: string; anomaly: Anomaly | FlowNote; light: Light; at: string; count: number; detail: Record<string, unknown>; replace?: boolean }) {
    const open = this.db.prepare("SELECT id, count, last_at FROM flow_anomalies WHERE flow = ? AND service = ? AND ref = ? AND anomaly = ? AND state = 'open'").get(a.flow, a.service, a.ref, a.anomaly) as Row | undefined;
    if (open) {
      this.db.prepare("UPDATE flow_anomalies SET light = ?, last_at = ?, count = ?, detail = ? WHERE id = ?")
        .run(a.light, a.at > open.last_at ? a.at : open.last_at, a.replace ? a.count : open.count + a.count, JSON.stringify(a.detail), open.id);
    } else {
      this.db.prepare("INSERT INTO flow_anomalies (flow, service, ref, anomaly, light, state, first_at, last_at, count, detail) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)")
        .run(a.flow, a.service, a.ref, a.anomaly, a.light, a.at, a.at, a.count, JSON.stringify(a.detail));
    }
  }

  closeFlowAnomaly(id: number, at: string) { this.db.prepare("UPDATE flow_anomalies SET state = 'closed', closed_at = ? WHERE id = ? AND state = 'open'").run(at, id); }

  /** Open anomalies of a service (or of every service), or a business's anomalies since a time (open and closed, newest first). */
  flowAnomalies(o: { service?: string; flow?: string; state?: "open"; since?: string; limit?: number }): FlowAnomaly[] {
    const where: string[] = [], args: string[] = [];
    if (o.service) { where.push("service = ?"); args.push(o.service); }
    if (o.flow) { where.push("flow = ?"); args.push(o.flow); }
    if (o.state) { where.push("state = ?"); args.push(o.state); }
    if (o.since) { where.push("(last_at >= ? OR state = 'open')"); args.push(o.since); }
    return (this.db.prepare(`SELECT * FROM flow_anomalies ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`).all(...args, Math.min(5000, o.limit ?? 1000)) as Row[])
      .map((r) => ({ id: r.id, flow: r.flow, service: r.service, ref: r.ref, anomaly: r.anomaly, light: r.light, state: r.state, firstAt: r.first_at, lastAt: r.last_at, count: r.count, detail: parse(r.detail) ?? {}, closedAt: r.closed_at ?? null }));
  }

  /** Closed anomalies older than a time go (30 days, with the other flow data). */
  pruneFlowAnomalies(before: string): number { return Number(this.db.prepare("DELETE FROM flow_anomalies WHERE state = 'closed' AND closed_at < ?").run(before).changes); }

  /** A person's change to a business, audited (FlowAction, §10.2.2 #7). */
  auditFlow(actor: Actor, flow: string, action: string) { this.insertAudit(actor, `service.flow.${action}`, flow, {}); }

  /** S37 step 7 (T8, T9): how a service reaches an evidence source (e2e_trace: the Graph and its sealed graph token). */
  traceSource(service: string, source: string): { body: unknown; savedAt: string; savedBy: string } | null {
    const r = this.db.prepare("SELECT * FROM service_trace_sources WHERE service = ? AND source = ?").get(service, source) as Row | undefined;
    return r ? { body: parse(r.body), savedAt: r.saved_at, savedBy: r.saved_by } : null;
  }

  setTraceSource(service: string, source: string, body: unknown, actor: Actor) {
    this.inTransaction(() => {
      this.db.prepare("INSERT INTO service_trace_sources (service, source, body, saved_at, saved_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(service, source) DO UPDATE SET body = excluded.body, saved_at = excluded.saved_at, saved_by = excluded.saved_by")
        .run(service, source, JSON.stringify(body), this.stamp(), actor.id);
      this.insertAudit(actor, "service.trace-source", service, { source });
    });
  }

  removeTraceSource(service: string, source: string, actor: Actor) {
    this.inTransaction(() => {
      this.db.prepare("DELETE FROM service_trace_sources WHERE service = ? AND source = ?").run(service, source);
      this.insertAudit(actor, "service.trace-source.remove", service, { source });
    });
  }

  // pages-rethink §10.2.4 step 4: the to-dos (one open per service and key: the same key again updates it) and the AI's
  // analyses. services/todos.ts decides; these only read and write.

  /** Opens a to-do, or updates the open one with the same service and key. */
  upsertTodo(t: Pick<TodoRecord, "service" | "flow" | "source" | "key" | "severity" | "title" | "detail" | "action" | "analysis">, by: string): { id: string; created: boolean } {
    return this.inTransaction(() => {
      const at = this.stamp();
      const was = this.db.prepare("SELECT id FROM service_todos WHERE service = ? AND key = ? AND state = 'open'").get(t.service, t.key) as Row | undefined;
      const action = t.action ? JSON.stringify(t.action) : null;
      if (was) {
        this.db.prepare("UPDATE service_todos SET flow = ?, source = ?, severity = ?, title = ?, detail = ?, action = ?, analysis = COALESCE(?, analysis), updated_at = ? WHERE id = ?")
          .run(t.flow, t.source, t.severity, t.title, t.detail, action, t.analysis, at, was.id);
        return { id: was.id as string, created: false };
      }
      const id = `td_${randomBytes(6).toString("hex")}`;
      this.db.prepare("INSERT INTO service_todos (id, service, flow, source, key, severity, title, detail, action, state, analysis, draft, created_at, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, NULL, ?, ?, ?)")
        .run(id, t.service, t.flow, t.source, t.key, t.severity, t.title, t.detail, action, t.analysis, at, by, at);
      return { id, created: true };
    });
  }

  todo(id: string): TodoRecord | null {
    const r = this.db.prepare("SELECT * FROM service_todos WHERE id = ?").get(id) as Row | undefined;
    return r ? toTodo(r) : null;
  }

  /** A service's to-dos (open by default), oldest first. */
  todos(service: string, state: TodoState | "all" = "open"): TodoRecord[] {
    return (state === "all"
      ? this.db.prepare("SELECT * FROM service_todos WHERE service = ? ORDER BY created_at, id").all(service)
      : this.db.prepare("SELECT * FROM service_todos WHERE service = ? AND state = ? ORDER BY created_at, id").all(service, state)).map((r) => toTodo(r as Row));
  }

  /** Closes an open to-do (done or dismissed), audited; false when it is not open. */
  closeTodo(id: string, state: "done" | "dismissed", actor: Actor): boolean {
    return this.inTransaction(() => {
      const at = this.stamp();
      const r = this.db.prepare("UPDATE service_todos SET state = ?, closed_at = ?, closed_by = ?, updated_at = ? WHERE id = ? AND state = 'open'").run(state, at, actor.id, at, id);
      if (!Number(r.changes)) return false;
      this.insertAudit(actor, `service.todo.${state}`, id, {});
      return true;
    });
  }

  setTodoDraft(id: string, draft: string) { this.db.prepare("UPDATE service_todos SET draft = ?, updated_at = ? WHERE id = ?").run(draft, this.stamp(), id); }

  addAnalysis(a: Omit<AnalysisRecord, "id">): number {
    const r = this.db.prepare("INSERT INTO service_analyses (service, run, trigger, state, session, requested_by, started_at, finished_at, machine_light, business_light, body, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(a.service, a.run, a.trigger, a.state, a.session, a.requestedBy, a.startedAt, a.finishedAt, a.machineLight, a.businessLight, a.body === null || a.body === undefined ? null : JSON.stringify(a.body), a.error);
    return Number(r.lastInsertRowid);
  }

  analysis(id: number): AnalysisRecord | null {
    const r = this.db.prepare("SELECT * FROM service_analyses WHERE id = ?").get(id) as Row | undefined;
    return r ? toAnalysis(r) : null;
  }

  /** A service's analyses, newest first (running ones included). */
  analyses(service: string, limit = 1): AnalysisRecord[] {
    return (this.db.prepare("SELECT * FROM service_analyses WHERE service = ? ORDER BY started_at DESC, id DESC LIMIT ?").all(service, Math.min(200, Math.max(1, limit))) as Row[]).map(toAnalysis);
  }

  /** Every running analysis (step 5 follows their sessions). */
  runningAnalyses(): AnalysisRecord[] {
    return (this.db.prepare("SELECT * FROM service_analyses WHERE state = 'running' ORDER BY id").all() as Row[]).map(toAnalysis);
  }

  /** The newest analyses of one check-up round (run), or of the newest round when none is given. */
  analysisRun(run?: string): AnalysisRecord[] {
    const id = run ?? (this.db.prepare("SELECT run FROM service_analyses WHERE run IS NOT NULL ORDER BY started_at DESC, id DESC LIMIT 1").get() as Row | undefined)?.run;
    return id ? (this.db.prepare("SELECT * FROM service_analyses WHERE run = ? ORDER BY service").all(id) as Row[]).map(toAnalysis) : [];
  }

  /** An analysis's outcome (state, session, end, body, error). */
  setAnalysis(a: Pick<AnalysisRecord, "id" | "state" | "session" | "finishedAt" | "body" | "error"> & Partial<Pick<AnalysisRecord, "machineLight" | "businessLight">>) {
    this.db.prepare("UPDATE service_analyses SET state = ?, session = ?, finished_at = ?, body = ?, error = ?, machine_light = COALESCE(?, machine_light), business_light = COALESCE(?, business_light) WHERE id = ?")
      .run(a.state, a.session, a.finishedAt, a.body === null || a.body === undefined ? null : JSON.stringify(a.body), a.error, a.machineLight ?? null, a.businessLight ?? null, a.id);
  }
}

/** §10.2.4 step 4: one row of service_todos. */
export interface TodoRecord {
  id: string; service: string; flow: string | null; source: TodoSource; key: string; severity: "failing" | "attention";
  title: string; detail: string; action: TodoAction | null; state: TodoState; analysis: number | null; draft: string | null;
  createdAt: string; createdBy: string; updatedAt: string; closedAt: string | null; closedBy: string | null;
}
const toTodo = (r: Row): TodoRecord => ({
  id: r.id, service: r.service, flow: r.flow ?? null, source: r.source, key: r.key, severity: r.severity, title: r.title, detail: r.detail,
  action: parse(r.action ?? null), state: r.state, analysis: r.analysis ?? null, draft: r.draft ?? null,
  createdAt: r.created_at, createdBy: r.created_by, updatedAt: r.updated_at, closedAt: r.closed_at ?? null, closedBy: r.closed_by ?? null,
});
/** §10.2.4 step 4: one row of service_analyses. body: record's analysis as it came (redacted). */
export interface AnalysisRecord {
  id: number; service: string; run: string | null; trigger: AnalysisTrigger; state: AnalysisState; session: string | null; requestedBy: string;
  startedAt: string; finishedAt: string | null; machineLight: Light; businessLight: Light; body: unknown; error: string | null;
}
const toAnalysis = (r: Row): AnalysisRecord => ({
  id: r.id, service: r.service, run: r.run ?? null, trigger: r.trigger, state: r.state, session: r.session ?? null, requestedBy: r.requested_by,
  startedAt: r.started_at, finishedAt: r.finished_at ?? null, machineLight: r.machine_light, businessLight: r.business_light, body: parse(r.body ?? null), error: r.error ?? null,
});

/** What a registered standalone instance or cluster carries besides its draft shape. */
export interface Registered { environment: string; draft: string | null; createdAt: string; createdBy: string; nginxUrl: string | null; nginxCheck: NginxCheck | null }
/** GET /flow/about through a service's nginx address, as the Deployer last tried it. */
export interface NginxCheck { url: string; at: string; ok: boolean; status: number | null; version: string | null; ms: number | null; error: string | null }
export interface GraphRun { id: number; at: string; by: string; reason: string; graph: string | null; services: string[]; state: "published" | "failed" | "skipped"; message: string; detail: Record<string, unknown> }

export type AlertLevel = "WARN" | "CRIT";
export interface ServiceAlert { id: number; service: string; member: string; rule: string; level: AlertLevel; state: "open" | "resolved"; openedAt: string; resolvedAt: string | null; updatedAt: string; detail: Record<string, unknown> }
export interface ServiceEvent { id: number; service: string; member: string | null; at: string; kind: string; detail: Record<string, unknown> }
const toAlert = (r: Row): ServiceAlert => ({ id: r.id, service: r.service, member: r.member, rule: r.rule, level: r.level, state: r.state, openedAt: r.opened_at, resolvedAt: r.resolved_at ?? null, updatedAt: r.updated_at, detail: parse(r.detail) ?? {} });

/** One pattern of a sample's log summary as it is stored (services/logs.ts). */
export interface LogPatternIn { pattern: string; level: string; logger: string | null; template: string; exception: string | null; firstAt: string; lastAt: string; count: number; first: string | null; last: string | null; bucket: string }
export interface LogPattern { member: string; pattern: string; level: string; logger: string | null; template: string; exception: string | null; firstAt: string; lastAt: string; total: number; count: number; firstSample: string | null; lastSample: string | null }

/** A sample's flat numbers (services/metrics.ts). */
export type Point = Record<string, number | null>;
export interface ServiceBulletin { service: string; member: string; node: string; id: number; at: string; level: string | null; category: string | null; source: string | null; sourceType: string | null; message: string | null; sourceId?: string; groupId?: string }
/** pages-rethink §10.2.4 step 1: one row of service_flow_counts (ref: group id; s2s-out "<target uri>#<port name>"; s2s-in the input port id). */
export interface FlowCountRow {
  service: string; bucket: string; kind: "group" | "s2s-out" | "s2s-in"; ref: string; name: string;
  flowfilesIn: number; flowfilesOut: number; bytesIn: number; bytesOut: number;
  /** §10.3: FlowFiles moved inside the group (0 for the S2S rows). */
  transferred: number;
  source: "sample" | "nifi-history";
}
/** §10.2.4 step 2: a stored v2 model revision. gate: the checks it was published with. */
export interface StoredFlowModel { service: string; revision: number; model: ModelV2; source: "ai" | "e2e_trace" | "migrated" | "register"; publishedAt: string; publishedBy: string; gate: unknown; topologyFp?: string | null }
const toFlowModel = (r: Row): StoredFlowModel => ({ service: r.service, revision: r.revision, model: JSON.parse(r.body), source: r.source, publishedAt: r.published_at, publishedBy: r.published_by, gate: parse(r.gate), topologyFp: r.topology_fp ?? null });
/** A change the gate held for a person (A8): the draft's segments of this service it would apply, those it removes.
 *  A business holds at most one per service (several services can each wait on the same business, e.g. the downstream
 *  sides of an S2S fan-out each proposing to join the upstream's business). */
export interface FlowPending {
  id: string; kind: "new" | "gone" | "merge" | "split" | "cross-service"; text: string; service: string; at: string;
  segments: unknown[]; remove: string[]; notes: unknown[];
}
export interface FlowRecord {
  id: string; name: string; nameBy: "ai" | "person"; status: FlowStatus; summary: string; reason: string | null;
  risks: { text: string; component?: string }[]; pendings: FlowPending[];
  stuck: { attentionS: number; failingS: number; by: "ai" | "person"; basis: string } | null;
  createdAt: string; confirmedAt: string | null; confirmedBy: string | null; updatedAt: string;
}
/** The pending column: a list (one per service), or one object as stored before it was a list. */
const pendingsOf = (v: unknown): FlowPending[] => (Array.isArray(v) ? v : v ? [v as FlowPending] : []);
const toFlow = (r: Row): FlowRecord => ({
  id: r.id, name: r.name, nameBy: r.name_by, status: r.status, summary: r.summary, reason: r.reason ?? null, risks: parse(r.risks) ?? [], pendings: pendingsOf(parse(r.pending)),
  stuck: r.stuck_attention_s && r.stuck_failing_s ? { attentionS: r.stuck_attention_s, failingS: r.stuck_failing_s, by: r.stuck_by ?? "ai", basis: r.stuck_basis ?? "" } : null,
  createdAt: r.created_at, confirmedAt: r.confirmed_at ?? null, confirmedBy: r.confirmed_by ?? null, updatedAt: r.updated_at,
});
/** §10.2.4 step 3: one row of flow_anomalies. */
export interface FlowAnomaly {
  id: number; flow: string; service: string; ref: string; anomaly: Anomaly | FlowNote; light: Light; state: "open" | "closed";
  firstAt: string; lastAt: string; count: number; detail: Record<string, unknown>; closedAt: string | null;
}
export type FlowChangeKind ="found" | "updated" | "confirmed" | "renamed" | "stuck" | "split-asked" | "not-right" | "ignored" | "watched" | "rejected"
  // S39 (§7.1): a business's registration.
  | "register" | "add-group" | "remove-group" | "rename" | "declare-handoff" | "unregister" | "place-worker"
  // S39 step 4: a shared module registered or changed; a business joined to it (or its group made into it).
  | "shared";
/** S39 (§7.1): one registered group of a business (role segment) or of a shared module (role shared). */
export interface FlowRegistration {
  owner: string; role: "segment" | "shared"; service: string; groupId: string; groupName: string; groupPath: string | null;
  slice: string; link: string | null; registeredBy: string; registeredAt: string;
}
/** S39 (§7.9): how long a registration draft lives without being touched. */
export const REGISTRATION_DRAFT_TTL_MS = 24 * 3600_000;
export interface RegistrationDraftGroup { service: string; group: { id: string; name: string; path: string }; link: string | null; addedBy: string; addedAt: string }
/** A spoken hand-over kept in a draft (the same fields as flow_handoffs). to is a group of the draft or the outside ({system}). */
export interface RegistrationDraftHandoff {
  id: string; from: { service: string; group: string; component: string; relationship?: string };
  to: { service: string; group: string } | { system: string }; quote: string; declaredBy: string; declaredAt: string;
}
export interface RegistrationDraft {
  id: string; createdBy: string; name: string | null; groups: RegistrationDraftGroup[]; handoffs: RegistrationDraftHandoff[];
  /** The last preview the chaining made (step 3); null until then. */
  preview: unknown | null; createdAt: string; updatedAt: string;
  /** S39 step 4: the draft's worker places (worker_places' shape). */
  places: WorkerPlace[];
  /** S39 step 6: the registered business this draft changes (its commit applies the difference); null for a new one. */
  flow: string | null;
  /** §7.9 (owner 2026-11-29): what the assistant understood of it (register explain); null until then. */
  analysis: DraftAnalysis | null;
  /** §7.9 (owner 2026-11-30): what the person wrote about the business (optional); the assistant reads it first. */
  description: string | null;
}
/** What a claim is about: a chain edge (segment ids from the preview), a told hand-over (hof_…) or an outside end. */
export interface DraftClaimEdge { from?: string; to?: string; handoff?: string; system?: string }
/** One thing the assistant is not certain of, for a person to confirm (Yes) or correct (No, then the assistant rewrites it).
 *  corrected = rewritten after a person's No: it still waits for a Yes (owner 2026-11-30). */
export interface DraftClaim {
  id: string; sentence: string; why: string; basis: string; edge?: DraftClaimEdge;
  state: "open" | "confirmed" | "corrected"; confirmedBy?: string; confirmedAt?: string;
}
export interface DraftAnalysis {
  story: string; claims: DraftClaim[]; name: string | null;
  /** The draft's groups and told hand-overs it was written against (draftBasis): another value now = stale. */
  against: string; by: string; at: string;
}
/** S39 step 4 (§7.8 6): one worker placed by the owner; service/group null = not in NiFi. */
export interface WorkerPlace { schedule: string; worker: string; service: string | null; group: string | null; quote: string; placedBy: string; placedAt: string }
/** S39 (§7.2): entries and exits are the module's endpoints (chain.ts ChainModuleEndpoint); [] for a module from before step 4. */
export interface SharedModule { id: string; name: string; createdBy: string; createdAt: string; updatedAt: string; entries: unknown[]; exits: unknown[] }
const sharedModuleOf = (r: Row): SharedModule => ({ id: r.id, name: r.name, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
  entries: r.entries ? JSON.parse(r.entries) : [], exits: r.exits ? JSON.parse(r.exits) : [] });
/** op (S39 step 5): the registration action the row is part of (one per service it touched); null before step 5. */
export interface FlowChange { id: number; flow: string | null; service: string; at: string; by: string; kind: FlowChangeKind; text: string; revision: number | null; verdict: GateVerdict | null; op?: string | null }
export interface ServiceCert { member: string; store: string; path: string | null; type: string | null; alias: string | null; chain: number | null; subject: string | null; issuer: string | null; notBefore: string | null; notAfter: string | null; readAt: string; error: string | null }
