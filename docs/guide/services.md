# Managed services

How the Deployer takes over NiFi clusters and standalone instances, shows their health with a machine light, and changes their configuration through drafts, revisions and confirmed plans.

A managed service is one NiFi cluster or one standalone NiFi instance. The navigation group "Services" has four pages: "Managed services", "Businesses", "Takeover" and "Certificates". Businesses are described in the businesses guide; this page is about the NiFi services themselves.

## Registering a service (Takeover page)

A service is registered by taking it over. The Takeover page works in steps (Discover, Draft, certificate, Confirm); nothing it does changes anything on the hosts.

1. **Discover.** One row per host that has a service executor. The "Discover" button asks that host's service executor to look for NiFi installations (it only reads). It is disabled while the executor shows Offline or a discovery is running. Optional fields "Install directory (optional)" and "Conf directory (if elsewhere)" add an installation that is stopped or not in a scanned directory ("Add another" adds rows). If no host has a service executor, the page says to install one and issue its token on the Hosts page.
2. **Draft.** "Make a draft from the newest discoveries" groups what was found into clusters and standalone instances and lists findings (differences between nodes, risks). Installations that are already registered are left out, and hosts with no finished discovery are named. In the draft each item can be given an Id (lowercase letters, digits and dashes; the id it is registered under) and a Note, then Save. "Remove from draft" leaves an item out. "Assess again" redoes the findings. "Ask the AI to explain" (optional, needs OMA) adds an "AI review". "Discard draft" registers nothing.
3. **Certificate.** Every item needs a certificate chosen before confirming: the NiFi's own certificate, either a version from the certificate library (Services > Certificates) or "the certificate on the host", kept as it is and saved to the library as "<service> (own)". Until one is chosen the service executor cannot connect to that NiFi (no nodes, queues, bulletins, trace, rolling changes). The page shows the DN to give the policies to. Operations must also add that DN in NiFi with the policies listed under "Before the takeover" (on a standalone NiFi, add the DN as a user first). If the keystore of the chosen library version is not the one on the host, confirming is refused.
4. **Confirm takeover.** Reads each installation's configuration files on its host and keeps them as revision 1. The button stays disabled while an item has unsaved id/note changes, or no certificate is chosen. Confirmed drafts appear under "Earlier drafts".

Who: viewers can read drafts; everything else on Takeover (Discover, make, edit, assess, review, confirm, discard) takes an administrator (the emergency account counts as one).

## The Managed services page

Cards, worst first, with a count line ("n failing · n needs attention · n waiting for you", or "All healthy · nothing waiting for you"). Each card shows the service id, environment, the machine light with the AI's sentence, how many businesses run there (a link to the Businesses page filtered to that service) and the number of things waiting for you. "Check now" starts an AI check-up of every service (any signed-in person); the line beside it says when the last check-up ran and when the next is due. "Take over more…" opens Takeover. With nothing registered the page offers "Open Takeover".

## The service page and its two lights

Opening a card shows the service id, the NiFi version, "cluster, n nodes" or "standalone", and the hosts, with tabs "Health" and "Configuration and changes". Buttons: "Rolling restart" (cluster) or "Restart" (standalone), "Remove" (administrators) and "NiFi UI".

There are two lights, each Failing, Attention, Healthy or Unknown:

- **The machine light** belongs to the service (this page and the card). It is computed by rules, about once a minute, from six checks shown as rows: Process (Nodes on a cluster), Disk, Memory, Collection, Cluster (coordinator), Certificate. Any failing row makes the light failing; otherwise Collection unknown makes it unknown; otherwise any attention makes it attention. Defaults: disk 85% attention and 95% failing (the fullest of the three repositories); heap above 85% for 10 minutes attention, an OutOfMemoryError in the log failing; certificate within 30 days attention, within 7 days or expired failing; Process failing when a standalone's process is gone or a cluster node is disconnected; Cluster failing when no node is primary or coordinator, attention for repeated ZooKeeper errors (3 in 5 minutes); Collection unknown when nothing was collected for 5 minutes (executor offline). The thresholds can be changed per service by an administrator through a to-do's "Change limits" button. Configuration drift is shown in the configuration summary but does not light.
- **The business light** belongs to each business, not to the service: it is shown on the Businesses page and a business's page. The service page only lists "Businesses affected by this", and only while the machine light is not healthy.

The Health tab also has: "AI analysis" (the reason, "What the AI looked at", when and why it ran, marked "out of date" when old; "Look again now" starts a new one for this service), "For you (n)" (to-dos) and a "Configuration and changes" summary with "Open →".

To-do buttons: "Apply the AI's change" opens a dialog and creates a configuration draft (nothing saved or restarted; needs the deploy role); a member start/stop/restart shows a plan first; "Change limits" (administrators); "Ask about this" opens Ask AI with the to-do as context; "Mark done" and "Not needed" (administrators only).

## Members and their states

A member is a cluster node or the standalone installation. States: Running; Stopped; Not found (never sampled and the host's newest discovery did not see it); Unknown (no sample for more than three sampling periods); Lost (the host's service executor is offline: nothing is known since its last sample). Always read a state with its "as of" time.

## Configuration drafts and changes

The "Configuration and changes" tab has four tiles (Kept, Drafts, Certificates, Changes) and pages Files, Certificates, Drafts, Changes, Revisions, and Drift (only while a host differs).

Flow: **draft, save, plan, confirm.**

1. **Draft.** Editing a key on Files ("Add to draft", "Remove key", "Edit text") starts or adds to an open draft. A draft is changes on one revision. The Deploy Assistant can also make one (verb `draft_change`, or "Apply the AI's change"); it never touches secrets, and a secret must be entered by a person. The AI only drafts.
2. **Review and save.** On Drafts a person sees what differs, the checks ("Findings": errors, warnings, info) and when it would be applied (No restart, Restart, Rolling restart, or Whole cluster stops and starts). "Save as revision N" keeps a new revision; the hosts keep their files. Errors do not stop a save; applying is held up only by errors the change introduces. A draft made on an older revision is stale: "Move to rN" first. An AI review of each saved revision appears afterward; it holds nothing up.
3. **Plan applying.** "Plan applying rN" (also in the pending bar) shows the plan first: files to write, steps, checks, "Timeouts and limits", and a "Why" box (required when the whole cluster stops). Nothing happens until you press the button and confirm once more. Restarts, "Start", "Stop" per member (Changes page) and "Back to rN" under Revisions work the same way.
4. **While running.** One change holds the service at a time. A stopped or paused change offers Continue, Roll back, "Close, accept as it is" and, for a process that did not stop, Force kill; "Stop here" halts a running one. Closing after writing began may leave old and new files mixed (shown as drift).

Who: anyone who can see the service sees drafts, plans, changes and revisions (secrets hidden). Changing drafts, saving, and starting or steering a change takes the deploy role of the environment: deploy-uat on UAT, deploy-prod on PROD (administrators have both). On PROD this is allowed only from a browser session, not with API keys; the Assistant's service key may only create a draft. The scheduled check-up's key never drafts. Showing a secret's value ("Show value") and setting a member's "Starts with" environment take an administrator in a browser session. Replacing or binding certificates takes an administrator, and `DEPLOYER_CREDENTIAL_ENCRYPTION_KEY` must be set.

## Removing a service

"Remove" on the service page (administrators, browser session only). It stops managing the service: the Deployer stops watching it and its alerts close. NiFi keeps running and no file on the hosts is touched. History stays, but the id is not used again: to manage it again, take it over under a new name. Blocked while a change holds the service ("finish or close it first").

## AI check-up and the settings it needs

Analyses need `DEPLOYER_OMA_CHECKUP_AGENT` (and the OMA connection); without it "Check now" and "Look again now" answer that the AI check-up is not configured. The scheduled check-up runs per `DEPLOYER_CHECKUP_CRON` (default every 4 hours) in `DEPLOYER_CHECKUP_TIMEZONE`; `DEPLOYER_CHECKUP_AUTO=off` in deployer.env stops the automatic ones (schedule, machine light turning red, opening a page), while Check now still works. See the businesses guide for the check-up itself.
