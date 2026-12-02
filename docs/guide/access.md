# Roles and sign-in

Who may do what in the Deployer, how people sign in through Workbench, the emergency account, and the API keys used by AI clients.

## How sign-in works

The Deployer keeps no users. Every request is checked with Workbench, which names the person's Groups; the Deployer decides what each Group allows. A disabled user or a removed Group takes effect at once. Sign in to Workbench first, then open the Deployer from there; the sign-in screen has a "Sign in with Workbench" button. If Workbench briefly stops answering, a session it confirmed in the last 15 minutes keeps working.

## Roles

| Role | How you get it | What you may do |
|---|---|---|
| Viewer | Workbench Group `deploy-viewer` | See everything (secrets masked), plan deploys, create your own personal API key. Cannot change anything. |
| UAT deployer | Group `deploy-uat` (includes view) | Deploy and change things in a UAT environment: builds, deploys, env files, managed-service configuration drafts and changes. |
| PROD deployer | Group `deploy-prod` (includes view) | The same, in a PROD environment (environment named prod). |
| Admin | A Workbench admin | Everything above in both environments, plus the admin-only functions below. |
| Emergency account | A password configured on the host | Acts as an admin, only while Workbench is unreachable. |

The environment decides which deploy Group counts: on a UAT Deployer it is `deploy-uat`, on a PROD Deployer it is `deploy-prod`. A person not in any of the three Groups (and not an admin) is refused with "You are not in any of the deploy-viewer, deploy-uat or deploy-prod groups."

Admin-only (refused with "Only Workbench admins can do this."): hosts (issue and revoke executor tokens, executor upgrades, discovery), the Deployer's own upgrade, the certificate library and binding, removing a managed service, setting the internal CA, publishing the model, revealing a secret's value, service and check-up keys, and Setup changes that touch Workbench or secrets. The environment-settings and manifest verbs (`save_environment`, `save_manifest`, `save_nginx_config`) are likewise offered only to an admin's personal key, and the Audit page is shown only to admins. The sidebar shows "Admin" under your name for admins, otherwise your `deploy-` Groups.

Browser-only: some actions refuse API keys even when the key's owner is allowed: upgrading executors or the Deployer, issuing executor tokens, removing a service, setting the internal CA, a start environment, showing a secret value. On PROD, changes (deploys, configuration, service changes) also need a browser session, not a personal API key.

## Emergency account

A single local admin whose password hash (DEPLOYER_EMERGENCY_PASSWORD_HASH, fixed in deployer.env) is set on the host. If it is not set, no emergency account exists.

- It can be used only while Workbench cannot be reached. The sign-in screen shows the "Emergency account" form only then; once Workbench answers again, logging in is refused ("Workbench is reachable; sign in with Workbench") and an existing emergency session stops working.
- A session lasts one hour. After five failed attempts in 15 minutes, further attempts are refused until the window passes.
- A banner on every page says the emergency account is in use. Every use, including failed logins, is audited and flagged in the Audit page. Use "Sign out" in the sidebar when finished.
- During first setup, before Workbench is deployed, it is also how an admin gets in; the Setup page says it stops working by itself once Workbench answers.
- It cannot create API keys (keys need a Workbench session).

## API keys (Admin > API keys)

For AI clients using the Deployer's `/mcp`. Keys need DEPLOYER_WORKBENCH_API_KEY_FILE so the owner can be confirmed with Workbench; otherwise the page says API keys are not enabled.

- Create: name (1 to 80 characters), expiry 7, 30, 90 or 365 days, then "Create". The key is shown once. Keys can be made only on the page with a Workbench session, never with another key or the emergency account.
- Personal key: acts as its owner, with the owner's current Groups (checked on every use). Anyone in a deploy Group can make one; viewers see and revoke only their own. If the owner is disabled or leaves all deploy Groups, the key stops working. A personal key of an admin also sees admin verbs; others do not.
- Service key (admins only; "read-only, for OMA Vault"): the Deploy Assistant's key. View permission only, with the read-only and draft verbs plus a few it is explicitly allowed (such as drafting a configuration change or registering a draft); it cannot deploy or change anything itself.
- Check-up key (admins only): for the Service Check-up agent; read-only managed-service verbs, and it never drafts configuration changes.
- Revoke: the Revoke link on the page (admins see all keys); an admin's own key may also revoke keys. Clients using a revoked or expired key stop at once. Last use is shown.
- A verb a key may not use is not listed for it.
