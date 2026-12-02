# AI features

The Deployer uses three OMA agents (Deploy Assistant, Onboarding Assessor, Service Check-up); the assistant chats beside the page, only proposes changes as cards a person applies, and also writes the daily brief and diagnoses failed deploys.

AI is optional: deploys work the same without it. The Setup page lists what is still missing (OMA address and key, the agents, Environments, Vaults), and the assistant, assessments, failure diagnosis and daily brief each say what they lack.

## The three agents

| Agent | What it is for | Settings |
|---|---|---|
| Deploy Assistant | The chat beside the page, failure diagnosis of failed or rolled-back deploys, the daily brief | `DEPLOYER_OMA_AGENT`, `DEPLOYER_OMA_ENVIRONMENT`, `DEPLOYER_OMA_VAULTS` |
| Onboarding Assessor | Reads an app's source for an onboarding assessment (Onboarding page) and drafts its manifest. It runs in its own isolated Environment | `DEPLOYER_OMA_ASSESSOR_AGENT`, `DEPLOYER_OMA_ASSESSOR_ENVIRONMENT`, `DEPLOYER_OMA_ASSESSOR_VAULTS` |
| Service Check-up | AI analyses of the managed services (NiFi), including the scheduled check-up | `DEPLOYER_OMA_CHECKUP_AGENT`, `DEPLOYER_OMA_CHECKUP_ENVIRONMENT`, `DEPLOYER_OMA_CHECKUP_VAULTS`, `DEPLOYER_CHECKUP_CRON`, `DEPLOYER_CHECKUP_TIMEZONE` |

Shared by all of them: `DEPLOYER_OMA_URL`, `DEPLOYER_OMA_API_KEY_FILE` (the Deployer's OMA key) and `DEPLOYER_OMA_APPLICATION_ID` (sessions are filed under that Application).

- Each agent's Environment is where its sessions run. If an Environment setting is empty, OMA's default environment is used.
- Vaults hold the keys the agent uses to call the Deployer's MCP (the Deploy Assistant uses a read-only service key; the Check-up has its own check-up key). Set them as comma-separated Vault ids. The keys are created on the API keys page: an admin picks the kind "Service key (read-only, for OMA Vault)" or "Check-up key (for the Service Check-up agent's Vault)".
- `DEPLOYER_CHECKUP_CRON` (default `0 */4 * * *`, every four hours) and `DEPLOYER_CHECKUP_TIMEZONE` (default `Asia/Shanghai`) set the scheduled check-up. The Deployer keeps one OMA schedule for it and puts it back in line when the agent, Environment, Vaults, cron or time zone differ. `DEPLOYER_CHECKUP_AUTO` set to off/false/0/no pauses the automatic check-ups; "Check now" on the Services overview still works.
- These settings are on the Environment variables page, card "Deployer", group "OMA". A value set on the page wins over deployer.env. A change takes effect only after the Deployer restarts (the page has a restart button).
- The agents' prompts and skills change only when the agent is republished in OMA and the setting points to the new agent id. Editing a setting does not change what an agent knows.

## The assistant: "Ask AI"

- Open it with the "Ask AI" button at the bottom right of any page. It appears only for people signed in through Workbench. The chat itself is Workbench's embedded assistant panel inside the Deployer page; the Deployer never opens a chat of its own. If the frame stays blank, the page says Workbench could not be loaded (unreachable, or the browser does not trust its certificate) and offers to open Workbench in a new tab.
- The Register page has its own chat column (one conversation per registration draft) and no Ask AI button.
- The panel can be dragged to resize, collapsed to a strip (the conversation stays), expanded, or closed. "Try asking" lists example questions for the page; clicking one copies it, and you paste it into the chat box.
- The assistant knows the environment, the page and what is open (an app, an assessment, a service, a draft).

## What it does itself, what it only proposes

The assistant reads through the Deployer's read-only MCP tools: status, apps, versions, plans, jobs, artifacts, environment variables (never secret values), and the managed services' data. It cannot change anything that runs.

What it writes itself, with no effect until a person acts:
- a configuration draft for a service (nothing is applied until a person saves it, then confirms a plan);
- a registration draft for a business (a person presses Register or confirms the changes on the page);
- to-dos a person asked it to save;
- a shared module registration with `commit`, only after the owner agreed in the conversation (the exception: it takes effect at once).

Everything else is a card in its reply. Applying a card runs the operation as the signed-in person, through the same checks as the page's own buttons:

| Card | Applying it |
|---|---|
| `plan_deploy` | Opens the deploy plan; the person still clicks "Confirm deploy" |
| `plan_rollback` | Opens a plan to go back to an earlier successful deploy |
| `build_artifact` | Starts a build (UAT only) |
| `set_env_value` | Saves a new env revision; nothing reaches the server until the person writes it from the Environment variables page. Secrets are never put in cards |
| `open_service_change` | Opens a configuration draft on the service's Changes section; the person reviews and saves it, then confirms the plan |

Only these operations are accepted, and only from Workbench's own origin.

## Who confirms

- UAT deploys: anyone in `deploy-uat`. PROD deploys: `deploy-prod`. Overriding promotion in PROD: an administrator, with a reason, on the page.
- Manual steps of a deploy are ticked by people on the page.
- The assistant never judges permissions itself; the Deployer checks permission, promotion and contracts when the card is applied.

## What it will not do

- Claim a deploy, configuration change or registration happened before a person did it on the page.
- Ask for, repeat or guess secret values, or reconstruct anything shown as `[hidden]`.
- Propose PROD versions the plan refuses, or ways around a blocking finding other than the administrator's override.

## Failure diagnosis

After every deploy that fails or rolls back, the Deployer opens an OMA session with the Deploy Assistant, gives it the job's steps, the end of the executor log and the Deployer's own step log, and keeps the answer on the deploy record. The answer has a cause, verbatim evidence lines, a suggestion and a confidence (high, medium, low). The assistant changes nothing; it may read more through the read-only tools. If it has no result after 10 minutes, or OMA is not configured, the record says so.

## The daily brief

- "Today's brief" is a card on the Deployer's home page. It is shown only there, never pushed.
- Once a day, after the hour set by `DEPLOYER_BRIEF_HOUR` (default 8, server time, 0–23), the Deployer gathers newer versions, what UAT runs that PROD does not, drift, failed deploys in the last 24 hours, deploys waiting for a person, and the services' to-dos, and asks the Deploy Assistant to write it up. If the morning check-up of the services has not finished, it waits up to an hour past that hour.
- Without OMA the card shows the gathered facts as a list instead. While writing it shows "AI is writing".
- "Read the full brief" and "Fold" expand and fold it; "Regenerate" makes a new one. Anyone signed in can read the brief; Regenerate needs a deploy group (`deploy-uat` or `deploy-prod`).
