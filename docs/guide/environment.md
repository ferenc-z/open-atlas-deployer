# Environment and settings

Where the environment's hosts, registries and app placement are kept (Environment settings), how each app's environment variables are changed and written to the server, how apps are reached (Ingress), and the Deployer's own settings card.

## Environment settings

Page: **Environment settings** (sidebar group Deploy). It holds one JSON document per environment, kept as numbered revisions. The first revision is created in Setup (or imported once from `environment.json` on the first start; after that the file is not read again, and the page warns when the file differs).

Top-level keys: `name` (uat or prod), `project` (compose project), `bindIp`, `registries` (name to image prefix), `requireEvaluation`, `hosts` (name to `address`, optional `bindIp` and `project`), `domain`, `nginx` (`certificate`, `certificateKey` paths), `extraHosts`, and `apps`. Each app entry has `version` (the version the environment is meant to run), `host`, `ingress`, `ca`, `uatSoakHours`, `overrides` (ports, volumes per component) and `settings`.

- Who: everyone signed in can read and export (**Export revision N**); only admins can edit.
- Edit: **Edit**, change the JSON, **Check** (shows findings, changed paths and a diff), add a note, **Save as revision N+1**. A save names the revision it was based on; if someone saved in between it is refused as stale, so reload and redo.
- Saving deploys nothing: a change takes effect at the next deploy of the affected app. Old revisions can be viewed in the Revisions table.
- Hosts and their executors are managed on the **Hosts** page.

## Environment variables of an app

Page: **Environment variables** (sidebar group Apps). One card per registered app, showing Deployed or Not deployed and its state: Not imported, Revision N not written, or In sync. The Deployer is the only maintainer of each app's env file on the server.

Flow, shown in the status strip (On the server, In the Deployer, Next):
1. **Import from the server** reads the existing file once so nothing is lost. **Import again** re-reads it.
2. **Edit** changes values; **+ Add a key**, remove a key (Will be removed), leave a secret field empty to keep it. **Save as a new revision** (optional change note). Nothing reaches the server yet.
3. **Review the plan and write…** shows findings and which services will restart; **Confirm write** runs a job. The plan blocks if the file was not imported, the executor is offline or too old for env writes, or the app has a job running.

Other things on the page: filter chips (missing, set, optional), search, a History tab (**Go back to this revision** saves an old revision as a new one), and **Compare with the other environment** (secrets compared only for equality; the other side's fingerprint is fetched from UAT or pasted).

Who: viewers can see values (secrets masked); changing, importing and writing need the environment's deploy group (`deploy-uat` in UAT, `deploy-prod` in PROD); only admins can **Show** a secret value, which is audited. The whole feature is off if `DEPLOYER_CREDENTIAL_ENCRYPTION_KEY` is not configured. A deploy is blocked when the new version's compose fragment uses a variable the server's file lacks.

## Ingress

Page: **Ingress** (sidebar group Apps), three tabs.
- **Addresses**: for each app its host, how it is reached (Through nginx, Direct, Not reachable from outside its host), its address and what nginx forwards to. Set in the environment settings: `domain`, each host's `address`, each app's `ingress` (`{ "kind": "nginx", "port": N }` or `{ "kind": "direct" }`). Two apps cannot share a port and path.
- **nginx configuration**: the Deployer only recommends the configuration; operations apply it. **Save as revision N** (needs the environment's deploy group) records it with a note, **Download revision N** gets the file, and the diff shows what changed. A "Changed" badge means the recommendation differs from the last saved revision.
- **Internal CA**: a PEM certificate that every deploy mounts at `/etc/open-atlas/ca.pem` with `NODE_EXTRA_CA_CERTS`, so containers trust other apps' HTTPS addresses. Only admins in a browser session can **Save**, **Replace** or **Remove** it; it takes effect at each app's next deploy.

Managed services have a separate **nginx address for Studio** on a service's Overview (Save and check, Check again, Remove). The page says only Workbench admins set it; the Deployer checks `/flow/about` through it and publishes the Studio graph again.

## The Deployer's own settings

On the Environment variables page, admins see a **Deployer** card first ("Its own settings"). Badge: **In effect**, or **Restart to apply**.

Rule: a value set on this page wins over `deployer.env`; `deployer.env` is the fallback, and **Remove** goes back to it (or to the default). The "From" column says deployer.env, This page or Default. Settings in the **Fixed in deployer.env** group can only be changed in the file; the page shows them with "deployer.env only". Changes take effect after the Deployer restarts: the **Restart the Deployer** button appears when changes are pending; it is refused while a job is running, and unavailable if the Deployer does not run from its image.

Groups and settings:
- Workbench: `DEPLOYER_WORKBENCH_URL`, `DEPLOYER_WORKBENCH_PUBLIC_URL`, and the **Workbench API key** row (checked against Workbench and in effect at once, no restart).
- Releases and GitHub: `DEPLOYER_RELEASE_REPO`, `DEPLOYER_RELEASE_TAG`, `DEPLOYER_GITHUB_TOKEN_FILE`, `DEPLOYER_GIT_SSH_KEY_FILE`, `DEPLOYER_ISSUE_REPO`, `DEPLOYER_ISSUE_TOKEN_FILE`.
- OMA: `DEPLOYER_OMA_URL`, `DEPLOYER_OMA_API_KEY_FILE`, `DEPLOYER_OMA_APPLICATION_ID`, `DEPLOYER_OMA_AGENT`, `DEPLOYER_OMA_ENVIRONMENT`, `DEPLOYER_OMA_VAULTS`, the `DEPLOYER_OMA_ASSESSOR_*` and `DEPLOYER_OMA_CHECKUP_*` ones, `DEPLOYER_CHECKUP_CRON`, `DEPLOYER_CHECKUP_TIMEZONE`, `DEPLOYER_OMA_BUILDER_URL`, `DEPLOYER_OMA_BUILDER_KEY_FILE`.
- Studio: `DEPLOYER_STUDIO_BUILDER_URL`, `DEPLOYER_STUDIO_TOKEN_FILE`, `DEPLOYER_STUDIO_DATA_URL`, `DEPLOYER_NIFI_OPS_GRAPH`.
- Promotion: `DEPLOYER_UAT_URL`, `DEPLOYER_UAT_KEY_FILE` (PROD only).
- Daily brief: `DEPLOYER_BRIEF_HOUR`.
- Fixed in deployer.env: `DEPLOYER_CREDENTIAL_ENCRYPTION_KEY`, `DEPLOYER_COMPARE_KEY`, `DEPLOYER_EMERGENCY_PASSWORD_HASH`, `DEPLOYER_PEER_KEY_SHA256`, `DEPLOYER_SECURE_COOKIES`, `DEPLOYER_BIND`, `DEPLOYER_PORT`, `DEPLOYER_BASE_PATH`, `DEPLOYER_DATA`, `DEPLOYER_ENVIRONMENT_FILE`, `DEPLOYER_GIT_KNOWN_HOSTS_FILE`.

Token settings (names ending in `_FILE`) can be pasted on the page instead of naming a file: the token is kept sealed and never shown again. That needs `DEPLOYER_CREDENTIAL_ENCRYPTION_KEY`; without it the row says it cannot be kept sealed. Each value is checked when saved (for example URLs must be http or https, `DEPLOYER_CHECKUP_CRON` needs five fields, `DEPLOYER_BRIEF_HOUR` is 0 to 23, `DEPLOYER_RELEASE_TAG` must contain `{version}`).

Who: only admins signed in with a browser session (or the emergency account) can read or change this card.
