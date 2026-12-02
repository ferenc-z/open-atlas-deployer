# Common problems

Problems people have actually run into, with the cause and what to do; check here before guessing.

## A new version does not show up for an app

The Deployer finds versions only from git tags in the app's repository, named `<app>-<version>` (for example `workbench-1.30.0`). A commit merged and pushed without its tag is not offered. Push the tag, then open the deploy dialog again.

## A build fails while cloning the repository

The build runs on the deploy executor's host, which clones the tag from the repository with the executor's token. If the clone fails or finds no such tag:

- check that the tag was pushed to the repository the app's manifest names;
- check the executor host's git configuration: a URL rewrite there (`insteadOf`) can send the clone to a stale local copy that lacks the new tag.

## Apps built from source have no image in the public registry

An app whose manifest builds from source is built by the executor and pushed to the environment's own registry; nothing is pulled from a public registry. If a version needs a build, the plan says so: run Build first, then create the plan again.

## The plan says the contract check was skipped

The contract check reads the version's release metadata from the repository. When it cannot be read (for example the file is missing for that tag), the check is skipped and the plan says so; it does not block the deploy. Look at the plan's message for which file could not be read.

## A setting was changed but nothing changed

The Deployer reads its own settings when it starts. A change saved on the "Deployer" card of the Environment variables page shows "At the next start" until the Deployer restarts; use the card's restart button (refused while a job is running).

A value set on the page wins over deployer.env. If a change made in deployer.env does not take effect, look at the card: a value set on the page is overriding it; Remove it there to go back to the file.

## A setting cannot be edited on the page

Settings in the "Fixed in deployer.env" group (keys, the emergency password hash, where the Deployer listens and keeps its data) are needed before the Deployer opens its state, so they can only be changed in deployer.env on the server, followed by a restart. Every other setting can be set on the page.

## The AI sessions run in OMA's default environment

Each AI feature runs its OMA sessions in the Environment its setting names: DEPLOYER_OMA_ENVIRONMENT (Deploy Assistant), DEPLOYER_OMA_ASSESSOR_ENVIRONMENT (Onboarding Assessor), DEPLOYER_OMA_CHECKUP_ENVIRONMENT (Service Check-up). When a setting is empty, OMA uses its default Environment. Set it on the Deployer card and restart the Deployer. An Environment backed by a sandbox must be running when a session starts.

## An executor shows as lost

The Deployer has not heard from that executor recently. After a host restart the executors must be started again on the host; the Deployer cannot start them. Once an executor runs and reaches the Deployer, the host shows online again.
