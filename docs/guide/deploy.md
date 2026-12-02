# Releasing and onboarding apps

How a new app gets into the Deployer (Onboarding), where deployable versions come from, and how a deploy runs: Build, plan, confirm, follow the job, go back, and promote from UAT to PROD.

## Who may do what

| Action | Who |
|---|---|
| See plans, history, artifacts, assessments | any signed-in user (viewer) |
| Create a plan | viewer (the plan itself shows a blocking finding if you lack the deploy group) |
| Confirm a deploy, tick manual steps, stop a deploy | `deploy-uat` in a UAT Deployer, `deploy-prod` in a PROD Deployer; admins have both |
| Build an image | `deploy-uat`, UAT only (PROD never builds) |
| Start an assessment, trial deploy, close an assessment | `deploy-uat`, signed in with Workbench in the browser (not an API key) |
| Register the app / adopt a manifest | admin only |
| Skip the promotion rule | admin only, browser session only, with a reason |

API keys can create plans in PROD but cannot confirm a PROD deploy: PROD deploys and their manual-step ticks accept only browser sessions.

## Onboarding a new app

Page: **Onboarding & assessments** (sidebar group Apps). Needs the AI set up first; the page shows an "Onboarding Assessor is not configured yet" banner listing what is missing (see the setup guide).

1. Enter a repository address (optionally a version) and press **Assess repository**. The Onboarding Assessor (an AI on OMA) reads the repository in an isolated sandbox and writes a draft manifest and a report. Without the Deployer's read-only SSH key (`DEPLOYER_GIT_SSH_KEY_FILE`) assessments cannot start: the Deployer clones over SSH and hands the source to the sandbox.
2. The result has a level: A deployable as is, B deployable with configuration, C needs repository changes, D not suitable. The page also shows the draft, a change log, the facts the Deployer scanned, and may offer an issue draft (for the repository author or for a new Deployer capability) with **Open the issue in the Deployer repository**.
3. You can edit the draft on the page (**Edit the draft on the page**, needs a reason of at least 4 characters, kept in the change log) and press **Validate draft**.
4. For level A or B, **Trial deploy in UAT** deploys it for real as a trial. Trial deploys happen only in UAT: assessments are refused in PROD.
5. An admin presses **Register the app**. Until then the app is marked as a trial.
6. **Close assessment** abandons it; an app in trial deploy is removed from the registry.

### Assessing a new version of a registered app

On the same page, **Assess a new version**: choose an app and a version. The AI compares the deploy files of the two tags and decides whether the manifest needs changes. Level "Manifest unchanged" is confirmed by an admin with **Confirm keeping the manifest**; otherwise an admin uses **Adopt the new manifest**. In the deploy panel, a version older than the first manifest shows "No manifest" and an **Assess this version** button instead of **Create plan**.

If the environment settings have `requireEvaluation`, a version newer than the manifest's starting version cannot be deployed until its assessment is finished and confirmed by an admin (or it has been deployed before).

## Where versions come from

The deploy panel (Overview, **Deploy…** on an app) lists the versions of the app's release repository: git tags matching the manifest's tag pattern, such as `workbench-<version>`, newest first. A version without a matching tag is not offered. Tags must look like `1.2.3` or `1.2.3-rc.1` after the prefix. The list is cached for a few minutes. If GitHub or SSH cannot be reached the panel shows the error and lets you type a version directly. Labels in the list: Running, Built, No manifest.

## Build, plan, confirm

1. **Build** (UAT only). Images the Deployer builds itself must be built for that version first. If the plan says the image "has not been built successfully yet", press **Build <version>** and wait for the build job. Builds need `deploy-uat`, an online executor, and no other job running for the app. The **Artifacts** view (Deploy history, Artifacts tab) lists every image by digest, where it came from (Built here, Pulled by tag, Digest from UAT, Back to an old version by digest), its BUILD.json and the deploys that used it.
2. **Create plan**. The plan lists findings (a cross mark blocks, a bullet is a note), each component in run order (who does it: Executor, Deployer or Person; now and after; impact), and the compose fragment diff. Blocking findings include: missing deploy group, no manifest, executor offline, another job running for the app, env variables the new version needs but the server's env file lacks, a component without a driver, and contract problems.
3. **Confirm deploy of <version>** is disabled while any finding blocks. For steps that restart containers you can choose **Deploy now** or **Deploy in 5/10/15/30 minutes, notifying Workbench users first**; that needs a Workbench API key and is cancelled with **Cancel this scheduled deploy**.
4. The job panel shows the steps. Manual steps pause the deploy until every checklist item is ticked; **Stop the deploy here** ends it (finished steps are kept, the deploy is marked failed). After the deploy the Deployer checks the app's address once; failure only warns.

States: Queued, Running, Succeeded, Failed, Rolled back, Refused.

## Going back

In **Deploy history**, open a deploy and press **Go back to this version** (only on a succeeded deploy). It makes a plan that redeploys the exact digests and manifest of that deploy; the promotion basis is "Deployed successfully here". The plan warns that data written by the newer version (database, data directories) may not work; data directories are backed up first.

## Promotion from UAT to PROD

A PROD Deployer deploys a version only if one of these holds (shown as "Promotion basis"):
- Deployed successfully in UAT (and, if the app sets `uatSoakHours`, has run there that long); PROD then deploys UAT's exact digests, not a rebuild.
- Officially released: the tag has a published GitHub Release that is not a draft or prerelease.
- Deployed successfully here before (going back).
- Skipped by an admin: after the plan shows "not promoted", an admin enters a reason and presses **Skip the promotion rule**. It is audited and marked on the deploy record.

PROD needs `DEPLOYER_UAT_URL` and `DEPLOYER_UAT_KEY_FILE` to read UAT's records. If the release bundle changed since UAT deployed, the plan blocks.

## Contract check

Apps can declare what they provide and require (read from the release manifest or package.json at the version's tag). The plan checks both ways against the versions of the other apps running in this environment: what this version requires must be provided, and what the others require must still be provided after it. An unmet contract blocks. It is a note, not a block, when: nothing provides a required name, another app's contract cannot be read, or the check itself cannot run. It is skipped when the app's manifest has no release repository, and apps with no running version or no release are not compared.
