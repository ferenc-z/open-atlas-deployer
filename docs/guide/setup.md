# First-time setup

The Setup page walks a new Deployer from nothing to a running Workbench with people signing in and the deploy groups in place; each step is checked on the spot, so steps done by hand are recognised.

## How it works

- Page: **Setup**. Until setup is complete it is the only page in the navigation. Afterwards it stays available and adds an optional **AI** section.
- Nothing is stored as progress: every step's state is worked out from what actually exists. States: Done, Next, Waiting (an earlier step is missing), Blocked (something is wrong, the text says what). Press **Check again** to re-read; the page also refreshes every 10 seconds.
- Who: everyone signed in sees the steps; acting on them needs an admin ("An administrator does this step"). Steps that touch Workbench or secrets need an admin browser session, not an API key. Before Workbench answers, the emergency account (admin) is how you sign in.
- Setup is complete when: the environment settings exist, Workbench is deployed by this Deployer and answers, the Deployer's Workbench API key works, and the three deploy groups exist. Level L0 means the page opens, L1 apps can be deployed, L2 people sign in with Workbench. On a development instance setup can be skipped by configuration.

## Steps in order

1. **Environment settings**. A form: Environment (uat or prod), Compose project, Domain (empty if apps are reached directly), Workbench HTTPS port, optional Certificate and Certificate key paths for nginx, Image registry (ghcr), Bind address. **Save the environment settings** creates revision 1 with one host, local. Refused if settings already exist or an `environment.json` file exists (it is imported as revision 1 instead). Blocked if that file cannot be read.
2. **Executors**. Every host named in the settings needs an online executor. For an offline one, issue a token on the embedded Hosts page, put it in the executor's `EXECUTOR_TOKEN_FILE` and restart it; on the host running the Deployer also set `EXECUTOR_DEPLOYER_DIR` and `EXECUTOR_DEPLOYER_IMAGE`. Waits for step 1.
3. **Workbench manifest**. UAT: **Import the Workbench manifest** (the one the Deployer ships). PROD: set `DEPLOYER_UAT_URL` and `DEPLOYER_UAT_KEY_FILE`, then **Take the registry from UAT**. Other apps are registered later (see the onboarding guide).
4. **Deploy Workbench**, or **Take over Workbench** if one already runs. Waits for steps 2 and 3.
   - New: enter the initial admin's email and **Generate Workbench's environment variables**. The initial admin's password is shown once: keep it, because once Workbench answers the emergency sign-in stops working. Then write the variables, optionally save the recommended nginx configuration for operations (people reach Workbench through nginx), and **Deploy Workbench…** (version 1.25.1 or newer).
   - Take over: Workbench must be 1.24.0 or newer, otherwise the step is Blocked and you upgrade it by hand. **Import Workbench's env file from the server**, then deploy; Workbench restarts once and the old compose root is kept as `compose.yaml.before-deployer`.
   - Blocked also when Workbench was deployed but its `/health` does not answer (check the container and `DEPLOYER_WORKBENCH_URL`). If a deployed Workbench is older than 1.24.0 the step asks for a newer deploy.
5. **Sign in with Workbench**. **Open Workbench** and sign in as an admin, then open the Deployer again. Done when you are a Workbench admin here.
6. **Workbench API key**. Create a key in Workbench Administration, API keys, paste it (**Check and keep the key**); it is checked by use, kept sealed and works at once. Blocked if Workbench refuses it. If the key cannot be kept sealed (no `DEPLOYER_CREDENTIAL_ENCRYPTION_KEY`) the step says why; the alternative is `DEPLOYER_WORKBENCH_API_KEY_FILE`.
7. **Deploy groups**. Creates `deploy-viewer`, `deploy-uat` and `deploy-prod` in Workbench (**Create ...**); add people to them in Workbench Administration, Groups. Waits for a working key. Members of `deploy-uat` and `deploy-prod` can deploy to UAT or PROD respectively; admins can do everything.
8. **Deployer in Workbench's app menu** (optional). **Add the Deployer to WORKBENCH_APP_LINKS** in Workbench's environment variables, then write them to the server (Workbench restarts).

## The AI section (optional, after setup)

Deploys do not need it. It lists what the Deploy Assistant, onboarding assessments, failure diagnosis and the daily brief still miss, each with Done, Next, Waiting or Blocked, and what it is needed for:
- **OMA**: deployed by this Deployer and answering; set `DEPLOYER_OMA_URL` and restart.
- **The Deployer's OMA application and key**: an Application and API key in OMA, key in the file `DEPLOYER_OMA_API_KEY_FILE` names, `DEPLOYER_OMA_APPLICATION_ID`.
- **Deploy Assistant published**: publish the agent, then set `DEPLOYER_OMA_AGENT` and `DEPLOYER_OMA_ENVIRONMENT`.
- **Onboarding Assessor and its isolated Environment**: `DEPLOYER_OMA_ASSESSOR_AGENT`, `DEPLOYER_OMA_ASSESSOR_ENVIRONMENT`.
- **Vault with a service key**: a service key (API keys page) stored in an OMA Vault for the Deployer's MCP address, ids in `DEPLOYER_OMA_VAULTS` and `DEPLOYER_OMA_ASSESSOR_VAULTS`.
- **Business Agent "Deploy Assistant" in Workbench**: created in Workbench Administration, Business Agents, pointing at the published OMA agent.
- **Deployer registered in Workbench (chat.embed)**: **Register the Deployer in Workbench** (admin) so the assistant chat appears on the Deployer's pages.

Settings can be changed on the Environment variables page's Deployer card (restart needed). Entry pages such as Onboarding show a banner naming what is still missing, with **Show the AI steps**.
