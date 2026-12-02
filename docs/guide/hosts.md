# Hosts, executors and certificates

How the Deployer reaches each host through its deploy and service executors, what to do when one is offline, how executors are upgraded, and how the certificate library and a service's certificate binding work.

## Hosts and executors

A host is a machine named in Environment settings (hosts). The Deployer never connects to a host: an executor on the host calls the Deployer over HTTPS with its own token and fetches jobs.

| Executor | What it does | Takes deploy jobs |
|---|---|---|
| Deploy executor | Builds, deploys and writes env files for the apps placed on its host (Docker). Also upgrades itself and, on its host, the Deployer. | Yes |
| Service executor | Manages and watches managed services such as NiFi on its host (no Docker needed): reads, changes, samples, certificates. | No ("Takes no deploy jobs") |

A host can have either or both. The Overview's "Hosts & executors" card and the Hosts page only show the executors a host really has; "Not installed" in a slot is not a fault. A host has a service executor once it has a service token or has called in. A host has a deploy executor when apps are placed on it, it has a deploy token or has called in, or it has no service executor either.

## Hosts page (Deploy > Hosts)

One row per host: address, executors (Online/Offline, version, what it is running), apps on the host, containers reported, and the tokens (prefix only).

- Online means a heartbeat in the last 30 seconds. A service executor row also says "runs as root", or a "Not root" badge: a non-root service executor sees and manages only that user's services.
- Admins can "Issue deploy token" and "Issue service token". The token is shown once with a Copy button. Put it on the host in the file that EXECUTOR_TOKEN_FILE names in `executor.env` (deploy) or `service-executor.env` (service), mode 600, then restart that executor. Earlier tokens keep working until revoked.
- Admins can "Revoke" (or "Revoke deploy" / "Revoke service" when the host has both): that executor stops reaching the Deployer at once. A token for one kind cannot be used by the other (the heartbeat is refused as a kind mismatch).
- Hosts themselves are added in Environment settings, not here.

## Offline or lost

Offline reasons the page shows: "has not sent a heartbeat yet", "No heartbeat ... for N seconds", or an unsupported protocol version.

- A deploy executor offline: deploys of the apps on that host wait until it is back. The Overview's "Needs you" card lists it with an "Open Hosts" button.
- A service executor offline: its managed services show the state "Lost" (nothing is known since its last sample).
- What to do: check the executor process on the host, check it can reach the Deployer, check its token was not revoked and is in the right env file. If a token was revoked or never issued, an admin issues a new one on the Hosts page.

## Executor upgrades

Where: the Overview ("Needs you" has an "Upgrade" or "Upgrade N" button; "Hosts & executors" has an Upgrade link per executor) and, for the service executor, the Hosts page too. Only admins in a browser session see the button; API keys (including the assistant's) cannot start upgrades.

- An upgrade is offered when the running version is older than the version this Deployer ships (the card shows both). The executor takes the release from its own source (EXECUTOR_UPGRADE_FROM on that host) and restarts; if the new version does not start, it goes back by itself. Services a service executor started keep running.
- "Upgrade N" runs every outdated executor one after the other; a failed one stops the rest and the Overview shows "The executor upgrade stopped".
- What blocks an upgrade (the page shows the reason in place of the button):
  - the executor is offline;
  - the running executor is too old to upgrade itself: install the new version on the host by hand once (install.sh);
  - EXECUTOR_UPGRADE_FROM is not set on the host (set it in executor.env or service-executor.env and restart the executor);
  - the host is running a job (deploy executor: a deploy or build on its host; either: another executor upgrade). Upgrade when it ends;
  - a service executor is in the middle of a change on a service on that host (also a stopped change). Upgrade when it ends;
  - the service executor's systemd unit has a KillMode other than `process`: restarting it would stop the NiFi it started. Add KillMode=process to the unit, run `systemctl daemon-reload`, then upgrade.
- The Deployer's own upgrade is on the same card (choose a version, "Review upgrade", then confirm; the Deployer is down for about a minute). It is carried out by the executor of the host that runs it.

## Certificate library (Services > Certificates)

Admins only; others see a message saying so. The assistant's `list_certificates` verb shows the library without files or passwords.

- One entry per certificate, kept as numbered versions. Files and passwords are stored encrypted in the Deployer and can never be downloaded. This needs DEPLOYER_CREDENTIAL_ENCRYPTION_KEY; without it the page says certificates cannot be kept.
- Adding: "Add a certificate" (or drop a new version into an existing entry). Pick keystore, truststore and `config.json` from the TLS toolkit together; passwords are read from config.json. A new entry needs a Name.
- Each upload is checked against every service that uses the entry (for example that the SAN covers the service's hosts). A service whose check fails cannot be picked and stays on its version.
- "Save vN and create N drafts" saves the version and creates one configuration draft per picked service; "Save vN only" just saves. Nothing changes on a host until a draft is saved and its change is run. Services still on an older version show "Create N drafts for vN".
- A version can be deleted only when no service uses it ("none · can be deleted"). Old versions stay so a rollout can be rolled back.
- The headline shows the soonest expiry among versions in use; warnings list expiring certificates and mismatches.

## Binding a certificate to a service

On Managed services, open the service, Configuration and changes, Certificates ("Certificate in use", then the rollout). Admins only.

- "Roll out vN" shows when a newer version of the service's library entry is in the library. It opens one dialog: the files and nifi.properties keys that change, the restart (rolling on a cluster), the checks, what happens if a node fails. "Start rollout" then makes (or reuses the open) certificate draft, saves it as a revision, plans the apply and starts it; the progress is pinned on top of the page. A plan that would stop the whole cluster is not started: it opens for the person to confirm. The draft, revision and change stay on Drafts, Revisions and Changes as usual.
- If the hosts' files differ from what is kept (drift, e.g. after an apply that did not finish), the dialog says which, and "Start from what the hosts have" records them as a new revision first (nothing on a host changes until the rollout starts). A file that is gone, or a change that is still running or stopped, has to be handled first (Drift, Changes).
- "More ways": "Roll out..." for another library version, uploading a new certificate (saved to the library; if it is what the hosts already have it is only bound, otherwise "Save and roll out..." opens the same dialog), and "Find the version in use" (or "Read the stores and find the version in use"), which only records which library version the hosts already have, with no draft and no restart.
- The library version shown is what Deployer keeps for the service. When a host's keystore is not that yet (an apply that did not finish), the page says "Saved: X vN, but not on the hosts yet", names what each host has, and offers "Roll out vN". "Find the version in use" goes by what the hosts have: it binds nothing while a host's keystore has not been read yet or differs from what is kept.
- If the nodes have different keystores, or the keystore is in no library version, the service shows "Own certificate"; upload it to keep it in the library. If the nodes differ, no single certificate is bound and the service's executor cannot call its NiFi until one certificate is on every node.
- The service executor fetches the bound version for its service from the Deployer.
