# Administration

The surfaces an owner uses to operate a site, and how each is authorised.

## The Recovery Page

`/_cfw` is one page for when the CMS admin will not load. It is not the day-to-day admin: the CMS
admin holds the modules, the code, the mail and the sign-in settings, and the page links there.

| section          | buttons                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------- |
| Needs You        | a line for each thing that is paused, halted or broken                                        |
| Health           | Check Health, Update Now                                                                      |
| Database Update  | Update Database, Show Update Log                                                              |
| Backups          | Download Database, Check Restore Range                                                        |
| Fix a Stuck Site | Clear Cache, Show Waiting Pages, Restart Page Builder, Discard Stored Pages                   |
| Restore Database | a form under the cards: a time or a restore code, and the word `replace`                      |
| Danger Zone      | Undo Database Update, Drop Waiting Pages, Reload Starter Data, and a link to the restore form |

Every button that changes the site asks first. The buttons that lose data sit in the Danger Zone.

The page no longer has the cron, traffic numbers, page indexing or mail buttons, or the limits
meters. The owner routes behind them stay, because drangler and the CMS screens call them.

Sign-in returns the browser to `/_cfw`, or to a path under `/admin/`, `/wp-admin/` or
`/administrator/`. A `next` value with whitespace, a control character, a backslash or a
protocol-relative prefix is dropped, and the browser lands on `/_cfw`.

## CMS Screens

The owner screens live in the CMS admin. The retired `/_cfw` addresses redirect to the matching
screen, so old links keep working:

| retired address  | Drupal                                    | WordPress                                     |
| ---------------- | ----------------------------------------- | --------------------------------------------- |
| `/_cfw/extend`   | `/admin/modules/drupflare`                | `/wp-admin/admin.php?page=drupflare-packages` |
| `/_cfw/git`      | `/admin/config/drupflare/code`            | `/wp-admin/admin.php?page=drupflare-code`     |
| `/_cfw/deploy`   | `/admin/config/drupflare/mail`            | `/wp-admin/admin.php?page=drupflare-mail`     |
| `/_cfw/access`   | `/admin/config/drupflare/sign-in`         | `/_cfw` (WordPress has no sign-in screen)     |
| `/_cfw/commands` | `/admin/config/development/drupflare-ops` | `/_cfw`                                       |
| `/_cfw/operate`  | `/_cfw`                                   | `/_cfw`                                       |

A site on Joomla, or on a CMS the Worker cannot name, sends every retired address to `/_cfw`.

The redirects answer before the owner check and before the object is asked, so a stale bookmark
costs nothing. The Cloudflare account connect returns to the CMS mail screen, carrying the outcome
in its query string.

The packages screen checks a package against the shipped lock, installs it and enables it. These are
three separate steps: a check writes nothing, an install fetches the package and writes its files,
and enabling turns the module on and reboots the interpreter. The same three are `/installable`,
`/install` and `/enable` for a script.

Drush spellings map to the operations the site registers, so `cache:rebuild`, `cache-rebuild`, `cc`
and `cr` are the same command. An operation with no driver is refused by name.

```text
cr                  rebuild the caches
en webform          install a module
en webform --dry    check whether it would install, without installing
status              generation, migration state, queue depth
```

## Inside Drupal's Own Admin

`/_cfw` is the host's surface and sits outside Drupal. The module adds a second one where a Drupal
administrator looks first:

| page               | path                              | what it shows                                                    |
| ------------------ | --------------------------------- | ---------------------------------------------------------------- |
| **Drupflare**      | `/admin/config/drupflare`         | the section, alongside Drupal's own configuration groups         |
| **Runtime Status** | `/admin/config/drupflare/runtime` | the replica pool, page tiers, warming, edge plan and write lanes |
| **Help**           | `/admin/help/topic/drupflare`     | what runs where, and which Drupal assumptions do not hold here   |

Runtime Status reads the same payload `/serve-stats` returns, so the admin page and the host report
cannot disagree.

## Single Sign-On

The sign-in screen in the CMS admin (Drupal: `/admin/config/drupflare/sign-in`) sets the issuer and
client id for the OpenID Connect provider the host serves at `/oidc`. The client secret goes in the
`OIDC_CLIENT_SECRET` binding. The redirect URI to register with the provider is shown on the screen,
and saving checks the issuer's discovery document at once, so a typo surfaces there and not at
someone's first login. The verification rules, the `drupal/externalauth` requirement and the
`drupal/openid_connect` alternative are on
[OIDC Login](../configuration/integrations/oidc-login.md#oidc-login).

## URL Routing

Drupal owns the URL space. Any path the Worker does not claim is served as a page, so `/`,
`/user/login`, `/admin` and `/node/1` all work. The Worker's own surfaces live under `/_cfw`, which
Drupal does not generate; its diagnostic and owner routes are single-segment names like `/health`
and `/export`.

Which site a request resolves to is decided in [`src/ops/site/id.ts`](../../src/ops/site/id.ts): a KV
mapping for the host, then the `SITE_ID` var, then the deployment's primary site, then the hostname
itself, then `site`. One deployment is one site, so a second domain pointed at the worker reaches
the site already claimed and does not open a new one. A host mapped in KV is an alias: its pages,
redirects and login cookie carry that host, and `drangler domain add <host>` writes the mapping and
the Custom Domain route. On `localhost` the hostname names no site, so it lands on `site`. `?site=`
is refused on the public routes, so a link cannot choose which site answers; an owner route accepts
it because the object checks the token itself, and `PW_DIAGNOSTICS=1` accepts it everywhere, which
is what `/serve?site=X&path=Y` uses.

## Deployment Report

`GET /deployment` answers the deployment document (the primary and the claimed sites) with what each
claimed site holds, and `GET /health` carries the same document under `deployment`. When the read of
that document fails or runs past 2 seconds, the answer adds `degraded` with the value `kv_read_failed`
or `kv_read_timeout`. The claimed list is then empty or the last one this isolate saw, and it does
not say the deployment has no claimed sites. A caller that is about to act on the list, such as a
retire, reads again and acts only on an answer with no `degraded` field.

## Retiring a Site

`POST /retire?site=<id>` with the body `{"confirm": "<id>"}` removes one site from a deployment. It
is an owner route answered by the Worker, with no route table entry for the object, because
it edits `CONFIG_KV` and the fleet database. The token is the target site's own, checked in the
Worker (with the same per-address failure budget as the other owner routes) and again in the
object. `PW_DIAGNOSTICS=1` does not open it.

The Worker refuses, before touching anything:

- the deployment's primary, and a sole claimed site, with 409; choose another primary with
  `PUT /deployment` first
- a body whose `confirm` is not the site id, with 400
- a site that is not in the deployment's claimed list, with 409, unless the URL carries `force=1`

An object that was never claimed usually has no owner token. With `force=1`, the owner token of the
deployment's primary retires it, and the audit entry names the actor as `primary:` plus the first
eight characters of the token's hash. The object accepts that only while it holds no owner token of
its own, so a claimed site, or any site with a token, is never reachable that way. A name whose object holds no tables and no alarm answers 404, so a typo does not mint an
object just to wipe it.

The audit entry is written first, to the `site:retired-log` key in `CONFIG_KV`, as a hash chain in
the format of the owner audit log, and is also printed with `console.log`. The object's own audit
ring is in the storage that the wipe deletes, so it cannot hold the entry. A refused or failed wipe
adds a second entry carrying the failing status.

The object then deletes its alarm and all of its storage, drops its interpreter and any retained
one, and answers 410 to every later request while that instance is resident. Its alarm and fill
scheduling do nothing from then on. After the instance is evicted the name is an empty object: a
request that reaches the host provisions a new site under it. Remove the host mapping, or the
route, to stop that.

The Worker then removes the site from the claimed list in the deployment document, deletes its
`cfw_fleet` row so the scheduled warm window stops driving it, and deletes every `site:host:<host>`
key that points at it. A failure in any of those three is reported under `warnings` in the answer,
and the wipe stands.

## Scripts

| command                 | what it does                                                  |
| ----------------------- | ------------------------------------------------------------- |
| `bun run dev:drupal`    | local worker with a real Durable Object                       |
| `bun run deploy`        | deploy to Cloudflare                                          |
| `bun run test`          | vitest: both projects, workers inside workerd                 |
| `bun run test:coverage` | the same, with merged coverage                                |
| `bun run test:node`     | only the node project (needs `node:sqlite`, a real PHP)       |
| `bun run typecheck`     | both tsconfig projects: the worker and `scripts/`             |
| `bun run build`         | hydrate the release payload: what a deploy runs               |
| `bun run build:local`   | build every generated artifact from source through Buildsmith |
