// Settings from the environment. Everything secret (the emergency password hash, the credential key) lives only in
// the host's env file for the Deployer.

import { join, resolve } from "node:path";
import type { TokenSource } from "./versions.ts";
import { CHECKUP_CRON, CHECKUP_TIMEZONE } from "./services/checkup-schedule.ts";

export interface Config {
  bind: string;
  port: number;
  /** The path the reverse proxy serves the Deployer under (§9.1), same domain as Workbench. */
  basePath: string;
  dataDir: string;
  /** Workbench as the Deployer reaches it, e.g. http://workbench:8090 on the compose network. */
  workbenchUrl: string;
  /** Where the browser signs in to Workbench. */
  workbenchPublicUrl: string;
  /** This environment's desired state (§7.1): name, registries, each app's version. */
  environmentFile: string;
  /** GitHub read-only token for listing a private release repo's tags. */
  githubTokenFile?: TokenSource;
  /** D46: the read-only SSH key the Deployer reads repositories with; none: the GitHub API. */
  gitKeyFile?: TokenSource;
  /** D46: pinned host keys; none: learned on the first connection. */
  gitKnownHostsFile?: string;
  /** service -> base URL, for asking /meta/contracts outside the compose network (development). */
  observeUrls: Record<string, string>;
  emergencyPasswordHash?: string;
  /** base64, 32 bytes: seals env secrets (§7.2). Without it env management is off. */
  credentialKey?: string;
  /** Shared by the UAT and PROD Deployers so secret fingerprints compare across them. */
  compareKey?: string;
  /** The Deployer's own env templates (env.template in a manifest). */
  templatesDir: string;
  /** The guide for the Deploy Assistant (docs/guide/<id>.md); docs/guide when unset. */
  guideDir?: string;
  /** §15.6 ②: the manifests this Deployer ships for the first setup (only Workbench's). */
  initialManifestsDir: string;
  /** GitHub's API (release bundles, release.json for contracts); a stand-in for tests and local runs. */
  githubApi: string;
  /** D39: where the Deployer's own versions are listed: "github:owner/name" (later "bitbucket:…"), tags as deployerReleaseTag. */
  deployerRelease?: { kind: "github"; repo: string } | { error: string };
  deployerReleaseTag: string;
  /** Workbench Administration → API keys key the drivers use (workbench-app, oma-agent; instead of W2 for now). */
  workbenchApiKeyFile?: TokenSource;
  /** Studio Builder MCP and the workspace token (oaw_v1., read + write) for studio-graph. */
  studioBuilderUrl?: string;
  studioTokenFile?: TokenSource;
  /** S37 step 7 (T8): Studio's data plane MCP (…:9632/mcp), read with each service's graph token (e2e_trace). */
  studioDataUrl?: string;
  /** Service ops §9.4: the nifi-ops graph's name in Studio (name or workspace/name); default nifi-ops. */
  nifiOpsGraph?: string;
  /** OMA Builder MCP and its key for oma-agent; OMA's API and key to archive older agents (optional). */
  omaBuilderUrl?: string;
  omaBuilderKeyFile?: TokenSource;
  omaUrl?: string;
  omaApiKeyFile?: TokenSource;
  /** Interface B (phase 6): the Deployer's own OMA Application, and the Agent, Environment and Vaults its sessions use. */
  omaApplicationId?: string;
  omaAgent?: string;
  omaEnvironment?: string;
  omaVaults: string[];
  /** Phase 7: the Onboarding Assessor and its isolated Environment (§10.5.2), and where issues go (D23). */
  omaAssessorAgent?: string;
  omaAssessorEnvironment?: string;
  omaAssessorVaults: string[];
  /** Ops step 5 (A1): the Service Check-up agent, its Environment and Vaults (its dpc_ key), and its OMA schedule. */
  omaCheckupAgent?: string;
  omaCheckupEnvironment?: string;
  omaCheckupVaults?: string[];
  checkupCron?: string;
  /** DEPLOYER_CHECKUP_AUTO (default on): off/false/0/no stops the automatic check-ups (schedule, machine-red, user-visit). */
  checkupAuto?: boolean;
  checkupTimezone?: string;
  issueRepo?: string;
  issueTokenFile?: TokenSource;
  /** Phase 8: the daily brief is made after this hour (server time), default 8. */
  briefHour: number;
  /** UAT side (§6.3): SHA-256 of the read-only keys PROD's Deployer may use on /api/peer/*. */
  peerKeySha256: string[];
  /** PROD side: UAT's Deployer as this one reaches it, and the file holding the read-only key. */
  uatUrl?: string;
  uatKeyFile?: TokenSource;
  secureCookies: boolean;
  webDir: string;
  /** A local development instance only (DEPLOYER_DEV=1 and DEPLOYER_DEV_SKIP_SETUP=1, never with NODE_ENV=production,
   *  which the image sets): setup counts as complete, so the pages open on a new state without Workbench. */
  devSkipSetup?: boolean;
}

/** `tokens`: tokens pasted on the page (D45), by the *_FILE setting they stand for; used when `env` names no file
 * (DeployerSettings.env() leaves the file out when the page has a token, so the page wins). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, tokens: Record<string, () => string> = {}): Config {
  const token = (key: string): TokenSource => (env[key] ? resolve(env[key]!) : tokens[key]);
  const workbenchUrl = env.DEPLOYER_WORKBENCH_URL;
  if (!workbenchUrl) throw new Error("DEPLOYER_WORKBENCH_URL is required: the Deployer authenticates every request with Workbench (design §9.1)");
  const dataDir = resolve(env.DEPLOYER_DATA ?? "data");
  const basePath = `/${(env.DEPLOYER_BASE_PATH ?? "/deploy").replace(/^\/+|\/+$/g, "")}`.replace(/^\/$/, "");
  return {
    bind: env.DEPLOYER_BIND ?? "0.0.0.0",
    port: Number(env.DEPLOYER_PORT ?? 8095),
    basePath,
    dataDir,
    workbenchUrl,
    workbenchPublicUrl: env.DEPLOYER_WORKBENCH_PUBLIC_URL ?? "/",
    environmentFile: resolve(env.DEPLOYER_ENVIRONMENT_FILE ?? join(dataDir, "environment.json")),
    ...(token("DEPLOYER_GITHUB_TOKEN_FILE") ? { githubTokenFile: token("DEPLOYER_GITHUB_TOKEN_FILE") } : {}),
    ...(token("DEPLOYER_GIT_SSH_KEY_FILE") ? { gitKeyFile: token("DEPLOYER_GIT_SSH_KEY_FILE") } : {}),
    ...(env.DEPLOYER_GIT_KNOWN_HOSTS_FILE ? { gitKnownHostsFile: resolve(env.DEPLOYER_GIT_KNOWN_HOSTS_FILE) } : {}),
    observeUrls: env.DEPLOYER_OBSERVE_URLS ? JSON.parse(env.DEPLOYER_OBSERVE_URLS) : {},
    ...(env.DEPLOYER_EMERGENCY_PASSWORD_HASH ? { emergencyPasswordHash: env.DEPLOYER_EMERGENCY_PASSWORD_HASH } : {}),
    ...(env.DEPLOYER_CREDENTIAL_ENCRYPTION_KEY ? { credentialKey: env.DEPLOYER_CREDENTIAL_ENCRYPTION_KEY } : {}),
    ...(env.DEPLOYER_COMPARE_KEY ? { compareKey: env.DEPLOYER_COMPARE_KEY } : {}),
    templatesDir: resolve(env.DEPLOYER_TEMPLATES_DIR ?? "templates"),
    guideDir: resolve(env.DEPLOYER_GUIDE_DIR ?? "docs/guide"),
    initialManifestsDir: resolve(env.DEPLOYER_INITIAL_MANIFESTS_DIR ?? "manifests/initial"),
    githubApi: env.DEPLOYER_GITHUB_API ?? "https://api.github.com",
    ...(env.DEPLOYER_RELEASE_REPO ? { deployerRelease: releaseSource(env.DEPLOYER_RELEASE_REPO) } : {}),
    deployerReleaseTag: env.DEPLOYER_RELEASE_TAG ?? "v{version}",
    ...(env.DEPLOYER_WORKBENCH_API_KEY_FILE ? { workbenchApiKeyFile: resolve(env.DEPLOYER_WORKBENCH_API_KEY_FILE) } : {}),
    ...(env.DEPLOYER_STUDIO_BUILDER_URL ? { studioBuilderUrl: env.DEPLOYER_STUDIO_BUILDER_URL } : {}),
    ...(token("DEPLOYER_STUDIO_TOKEN_FILE") ? { studioTokenFile: token("DEPLOYER_STUDIO_TOKEN_FILE") } : {}),
    ...(env.DEPLOYER_STUDIO_DATA_URL ? { studioDataUrl: env.DEPLOYER_STUDIO_DATA_URL } : {}),
    ...(env.DEPLOYER_NIFI_OPS_GRAPH ? { nifiOpsGraph: env.DEPLOYER_NIFI_OPS_GRAPH } : {}),
    ...(env.DEPLOYER_OMA_BUILDER_URL ? { omaBuilderUrl: env.DEPLOYER_OMA_BUILDER_URL } : {}),
    ...(token("DEPLOYER_OMA_BUILDER_KEY_FILE") ? { omaBuilderKeyFile: token("DEPLOYER_OMA_BUILDER_KEY_FILE") } : {}),
    ...(env.DEPLOYER_OMA_URL ? { omaUrl: env.DEPLOYER_OMA_URL } : {}),
    ...(token("DEPLOYER_OMA_API_KEY_FILE") ? { omaApiKeyFile: token("DEPLOYER_OMA_API_KEY_FILE") } : {}),
    ...(env.DEPLOYER_OMA_APPLICATION_ID ? { omaApplicationId: env.DEPLOYER_OMA_APPLICATION_ID } : {}),
    ...(env.DEPLOYER_OMA_AGENT ? { omaAgent: env.DEPLOYER_OMA_AGENT } : {}),
    ...(env.DEPLOYER_OMA_ENVIRONMENT ? { omaEnvironment: env.DEPLOYER_OMA_ENVIRONMENT } : {}),
    omaVaults: (env.DEPLOYER_OMA_VAULTS ?? "").split(/[\s,]+/).filter(Boolean),
    ...(env.DEPLOYER_OMA_ASSESSOR_AGENT ? { omaAssessorAgent: env.DEPLOYER_OMA_ASSESSOR_AGENT } : {}),
    ...(env.DEPLOYER_OMA_ASSESSOR_ENVIRONMENT ? { omaAssessorEnvironment: env.DEPLOYER_OMA_ASSESSOR_ENVIRONMENT } : {}),
    omaAssessorVaults: (env.DEPLOYER_OMA_ASSESSOR_VAULTS ?? "").split(/[\s,]+/).filter(Boolean),
    ...(env.DEPLOYER_OMA_CHECKUP_AGENT ? { omaCheckupAgent: env.DEPLOYER_OMA_CHECKUP_AGENT } : {}),
    ...(env.DEPLOYER_OMA_CHECKUP_ENVIRONMENT ? { omaCheckupEnvironment: env.DEPLOYER_OMA_CHECKUP_ENVIRONMENT } : {}),
    omaCheckupVaults: (env.DEPLOYER_OMA_CHECKUP_VAULTS ?? "").split(/[\s,]+/).filter(Boolean),
    checkupCron: env.DEPLOYER_CHECKUP_CRON?.trim() || CHECKUP_CRON,
    checkupAuto: !/^(off|false|0|no)$/i.test(env.DEPLOYER_CHECKUP_AUTO?.trim() ?? ""),
    checkupTimezone: env.DEPLOYER_CHECKUP_TIMEZONE?.trim() || CHECKUP_TIMEZONE,
    ...(env.DEPLOYER_ISSUE_REPO ? { issueRepo: env.DEPLOYER_ISSUE_REPO } : {}),
    briefHour: Number(env.DEPLOYER_BRIEF_HOUR ?? 8),
    ...(token("DEPLOYER_ISSUE_TOKEN_FILE") ? { issueTokenFile: token("DEPLOYER_ISSUE_TOKEN_FILE") } : {}),
    peerKeySha256: (env.DEPLOYER_PEER_KEY_SHA256 ?? "").split(/[\s,]+/).filter(Boolean),
    ...(env.DEPLOYER_UAT_URL ? { uatUrl: env.DEPLOYER_UAT_URL } : {}),
    ...(token("DEPLOYER_UAT_KEY_FILE") ? { uatKeyFile: token("DEPLOYER_UAT_KEY_FILE") } : {}),
    secureCookies: (env.DEPLOYER_SECURE_COOKIES ?? "true") !== "false",
    webDir: resolve(env.DEPLOYER_WEB_DIR ?? "dist/web"),
    ...(devSkipSetup(env) ? { devSkipSetup: true } : {}),
  };
}

/** The development switch for setup: read only with DEPLOYER_DEV=1, ignored in production (NODE_ENV=production). */
export function devSkipSetup(env: NodeJS.ProcessEnv): boolean {
  return env.DEPLOYER_DEV === "1" && env.NODE_ENV !== "production" && env.DEPLOYER_DEV_SKIP_SETUP === "1";
}

/** D39: one source for the Deployer's versions, written "<kind>:<repository>"; only GitHub is read for now. */
export function releaseSource(value: string): { kind: "github"; repo: string } | { error: string } {
  const m = /^(?:(\w+):)?([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)$/.exec(value.trim());
  if (!m) return { error: `DEPLOYER_RELEASE_REPO ${value} is not "github:owner/name"` };
  if (m[1] && m[1] !== "github") return { error: `DEPLOYER_RELEASE_REPO: ${m[1]} is not read yet; only github: is` };
  return { kind: "github", repo: m[2]! };
}
