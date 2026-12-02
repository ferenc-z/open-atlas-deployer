# Businesses on the services

What a registered business is, how to register and change one, how its light and the AI's analyses and to-dos work, how one piece of business data is traced, and how the Service Check-up runs.

## What a business is

A business is what its owner registers: the NiFi process groups it uses, at any depth, on any service (a group brings its sub-groups). The Deployer chains them (canvas links, S2S, MQ, schedule definitions, shared modules) and watches only registered businesses. Registering starts the monitoring; nobody has to approve it. The "owner" is the person who registers it and answers the questions; the Deploy Assistant helps but never commits.

## The Businesses page

Navigation "Services" > "Businesses". One row per registered business: name, light (Failing, Attention, Healthy, Unknown), one sentence, "Runs on" the services, the number of groups and "registered by". Filters: status chips (All, Failing, Attention, Healthy, Unknown), a Service selector, and "Only mine" (businesses you registered). "Register a business" opens the Register page. At the bottom, "Shared modules": a module is registered once with its entrances and exits, a business whose groups connect to them is linked automatically, and its health is shown as a whole. "Register a shared module" opens Ask AI (the assistant's `register` verb with action `shared`). Everyone who can sign in can read the page.

## A business's page

Opened from a row. Top: name, light, the AI's sentence, and "How the data flows" (a diagram: shaded = a service, box = a process group, dashed = outside NiFi, red dashed = where data is lost, purple dashed = a handoff described by a person that NiFi cannot see). Then "Problems now" (each with the anomaly, count, since/latest, a cause, "AI advice" and "Open in NiFi" — the Deployer never changes the canvas; fix in NiFi), "Last 7 days", and a folded "About this flow": entrance, exits, "Find a file by" (file name, email sender or subject attribute), who registered it and when, shared modules, registered process groups, "When is data stuck?", "Design risks" and "Registration history".

The business light is the data being right, not how much there is. Anomalies: Processing failed, Invalid data, Stuck, Handover lost, Processor error, Data dropped, End-to-end check failed (Other drops are noted without lighting). Handover lost and Data dropped are failing; the others attention. Unknown shows a reason: "Not confirmed yet", "Model rejected", "No data yet" or "Collection gap". "When is data stuck?" sets "Attention after" and "failing after" minutes (whole minutes, attention smaller than failing); only an administrator can save it.

In About: "Add or remove groups" opens Ask AI; "Rename" (anyone signed in); "Unregister" (anyone signed in; confirmation says Deployer stops watching, problems close, NiFi is not touched, and the registration history is deleted with it).

## Registering a business (Register page)

"Register a business" > Register page. It opens a draft by itself (kept for a day; "Start over" discards it). The Deploy Assistant chat is on the right when you signed in through Workbench; without it you can still do every step on the page.

1. **Paste the NiFi links.** One link per line; they can be on different machines. If the Deployer cannot place an address, add `service=<service id>` after the link. "Read the links" adds the groups (refusals appear next to the step; "Remove" takes a group out). Optional "Describe the business" (up to 4000 characters, "Save"): the assistant reads it first; what it says and the canvas does not show becomes a claim to confirm.
2. **How this business runs.** The page reads how the groups connect and draws the path. "Let the assistant analyze" / "Analyze again" puts the question into the chat (you press send); the assistant writes a story and claims ("Is this right?"): answer Yes, or No (tell the assistant what happens instead; it rewrites the claim and you must confirm it again). "Still to connect" lists gaps, one card each: tell the hand-over in your words ("Connect"), "Place it" for a schedule's worker, or "Register <group> too". Hand-overs NiFi cannot show must be described by the owner; the assistant checks them before recording. If schedule definitions cannot be read for a service, an administrator must connect them (the service's e2e_trace source, a Studio graph).
3. **Name and register.** Steps 2 and 3 stay inert until the step before is done. "Register" needs a name, no open gaps, no unusable groups and every claim of a current analysis confirmed. Only a person's click registers; the assistant's key is refused (`register/person-only`) for commit and unregister. Refusals: gaps-open (back to step 2) and gate-rejected (problems explained; "Tell the AI" copies a sentence for the chat).

To change a registered business, the assistant makes a draft that copies it (`register` action `draft` with the business); the business's page shows "Changes waiting for you" with "Confirm changes" and "Discard". A draft that removes every group is refused: unregister instead. Anyone who can sign in may register, confirm and unregister; the check-up's key cannot register.

## Tracing one piece of business data

There is no trace page: ask the Deploy Assistant, or use the `trace` verb (`POST /api/services/<id>/trace`, any signed-in person or key). Give a clue: `fileName`, `emailFrom` or `emailSubject` (at least one, up to 256 characters), optionally `flow` (a business) and `from`/`to` (default the last 24 hours, at most 31 days). It follows the business model across services and returns the steps and a verdict: completed, failed, dropped, stuck, handover-lost, insufficient, in-progress, and where it stopped. It needs registered businesses. For one FlowFile use `look` kind `provenance`.

## The AI analyses and to-dos

An analysis (the AI's sentences, "AI analysis", "What the AI looked at") is written by the Service Check-up agent with the `record` verb. To-dos ("For you") are written with `record` too: one short title, detail, and at most one button (apply a configuration change, member start/stop/restart, change limits, confirm flows, open in NiFi). The Assistant's key writes to-dos only; it cannot write an analysis or close to-dos. A personal key needs the administrator role for `record`. Marking "Mark done" or "Not needed" takes an administrator. The verbs: `describe` (lights, businesses, to-dos, analysis, gaps), `look` (raw data by kind), `trace`, `register`, `record`, `draft_change`.

## The Service Check-up

An AI agent (`DEPLOYER_OMA_CHECKUP_AGENT`, its Environment `DEPLOYER_OMA_CHECKUP_ENVIRONMENT`, vaults `DEPLOYER_OMA_CHECKUP_VAULTS`) looks at the services with its own read-mostly key and records an analysis and to-dos for each. It never changes a configuration.

- **Scheduled:** an OMA schedule (default `DEPLOYER_CHECKUP_CRON` every 4 hours, time zone `DEPLOYER_CHECKUP_TIMEZONE` default Asia/Shanghai).
- **Automatic triggers:** a machine light turning red; a person opening a page while a service is not green and its analysis is out of date (at most once an hour per service).
- **On demand:** "Check now" on the Managed services page (all services) and "Look again now" on a service page; any signed-in person.- `DEPLOYER_CHECKUP_AUTO=off` in deployer.env stops the automatic ones; a person's still start. Without the agent configured, on-demand checks answer "The AI check-up is not configured".
