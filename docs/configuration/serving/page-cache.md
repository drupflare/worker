# Page Cache Settings

Settings for the KV page tier, stale serving, the in-memory cache bins and the compiled plan tier.

## The KV Page Tier

`PAGE_KV` is a cross-colo tier between the edge cache and the Durable Object, on for both plans
whenever the namespace is bound. It still costs one Worker request, since the Worker has to run to
consult it, so what it buys is latency and never serving ceiling. A missing binding always wins over
`PAGE_KV_ENABLED`.

Free KV allows 1,000 writes a day for the whole account, and `CONFIG_KV` draws on the same allowance.
So the object grants each page write: an answer that may be stored carries `x-cfw-kv-grant`, and the
front worker stores nothing without it. The object counts its grants in its daily meter row and stops
at `KV_WRITES_PER_DAY`, 800 on free. Past that, the site keeps serving from what it already stored
and from the object. Only the primary grants, so replica lanes do not multiply the budget.
`/serve-stats` reports `pageKv.writesToday` against `pageKv.budget`. Compiled plans share the namespace
and carry no budget, so on free they are written only when `PAGE_KV_ENABLED` is `1`.

Stored pages are keyed by site, generation and path, so a generation bump invalidates every one of
them without enumerating or deleting anything. KV has no bulk delete, so a scheme needing one would
be uninvalidatable in practice. `PAGE_KV_TTL` is therefore a floor on garbage, and no kind of
freshness knob.

## `NEVER_STALE`

Because the previous generation's entries are still in KV after a bump, a miss at generation `N` can
be answered from `N-1` or `N-2` while the current one regenerates on the alarm chain. The response
carries `x-cfw-edge: STALE` and `x-cfw-stale-behind`, and the regeneration is queued rather than run
inline, so the visitor never waits for a render on a path that has been rendered before.

Two bounds apply together. The generation depth is 2, so a stale answer is at most two content changes
behind; a 24 hour wall-clock bound on top of it stops an abandoned site serving last month's page.

A session-carrying response can never be served stale, and that is structural rather than a check: the
stale read sits behind the same `edgeWanted` gate that requires a non-personalised response. On top of
it, a built-in deny-list refuses `/user`, `/admin`, `/cart`, `/checkout` and the other paths where a
one-change-old answer is wrong rather than merely old. `NEVER_STALE` is a comma-separated list of extra
prefixes and is added to that list rather than replacing it, so a site cannot make its own login
page staleable by configuring badly.

Consumers: `staleAllowed()` and `readStalePage()` in `src/ops/page/store.ts`.

## `MEMORY_CACHE_BINS`

A cache bin named here is held in the interpreter's memory for the life of the incarnation instead of
in the tenant's SQLite. `pib_run` performs no request shutdown, so a class static survives from one
Worker invocation to the next, which is what makes this a real tier here and a test double on an
ordinary PHP host.

The default is `dynamic_page_cache` and `menu`. `MEMORY_CACHE_BINS=none` turns the tier off, and a
variable set to an empty string takes the default, the same as an unset one.

In a measured re-render after a tag invalidation, the bin in memory charged 4 rows where the bin in
SQL charged 8, for a byte-identical page (workerd, shipping pack, the two arms differing by this
variable only). This is a tag-invalidated re-render, not the `realRender` class. That class, a
first render of `/user/login` with both bins empty, charges 1 row in memory and 8 in SQL
(`tests/integration/rows/per-fill-audit.spec.ts`, 2026-11-02). Rows written is the meter that bounds regeneration.

After an interpreter drop the in-memory bin is empty, and the next render rebuilds it. Across a drop,
the in-memory setting charged 2 rows against 6 for the SQL bin. The cost is isolate memory for the
entries held and CPU on the rebuilding render.

Bin names are bare, without the `cache_` prefix: `MEMORY_CACHE_BINS=dynamic_page_cache,render`.

An entry is validated against the cache-tag checksum on every read, the same test the database
backend applies, so an invalidation that arrives as replicated SQL rather than as a PHP call still
refuses it. That is the property a read replica depends on and the reason this is not core's
`MemoryBackend`.

`MEMORY_CACHE_MAX_ITEMS` bounds each bin. It is a count rather than a byte budget because measuring
bytes means serialising the value, which is the cost moving the bin out of SQL removes; the isolate's
own 112 MiB recycle is the backstop underneath it.

Both are on `KV_OVERRIDABLE`. The value is read when `settings.php` is composed, which happens on
every boot because the pack's filesystem is remounted each time, so a change takes effect on the
next interpreter boot rather than needing a redeploy. Source: `memoryCacheBins()` in
`src/do/levers.ts`, and `CfwCacheBackendFactory` in the `drupflare` module.

## `EDGE_PLAN`

The compiled-plan tier in the front worker. On by default on both plans; `0` opts out, and an empty
value is treated as unset. It is the only tier that answers an authenticated page without a
Durable Object hop, because it is the only one whose key is per-visitor: the shared page tiers are
keyed without a user and must never hold one.

Two warm renders of the same page compile a plan. A render that warmed its route is discarded,
because it fills Drupal's asset library cache and its stylesheet list differs from every later
render; the object marks such a render by the cache rows it wrote, and without that mark the first
render is discarded. The plan must reproduce both renders byte for byte, hold no slot it cannot
generate, and survive a re-diff against a freshly generated one. Anything else falls through to an
ordinary render.

The key is the site, the generation, the path and the visitor's role set. Two properties make
that narrow key safe. A plan is compiled only from renders by two DIFFERENT sessions of the role set,
so anything constant for one user and different for another shows up as a region the compiler cannot
name and the plan is refused; and it is served to a session only once that session's own render has
agreed with it.

A site with a single editor never produces a second session, so a plan is also compiled under a key
that names the session and is served to nobody else. It is held in isolate memory and never mirrored
to `PAGE_KV`. The shared plan is preferred whenever one exists.

Slots are the values that differ per request or per visitor: `form_build_id`, a view's DOM id, the
session CSRF token in the logout link, and the tokens an admin page carries for one session (a form's
`form_token`, the run-cron and update-check links, a theme link). The first two are generated fresh.
The CSRF token is substituted from what the visitor's own last render carried. A session token is
substituted only after two renders of the same session cookie showed the same value, and a write or a
rotated cookie forgets it. A plan holding a slot this isolate cannot fill from the visitor's own
renders does not run.

A plan held for one session may also carry short volatile text, such as "2 minutes ago" or a count,
and serves it from that session's latest render. A shared plan never does.

A visitor is identified by their cookies less the analytics and consent ones, which change between
views.

A response that rotates the session is never compiled: a `Set-Cookie` that sets a value the request
did not already hold. Drupal re-sends the session cookie unchanged on every request when
`session.cookie_lifetime` is non-zero (its default is 2000000), so a `Set-Cookie` header alone does
not mean rotation.

Served responses carry `x-cfw-cache: PLAN` and `x-cfw-plan: mem`, `private` or `kv`; everything else
reports on `x-cfw-plan` why it did not.

`x-cfw-plan` is the edge plan and nothing else. The Cloudflare account plan is `x-cfw-account-plan`.
`x-cfw-v` carries the header contract version, and a client checks it before reading either.

An isolate serves against the last generation it learned from the object, and stops after 60 seconds
without re-learning one. That is the staleness bound for a write made somewhere else. A write by the
visitor moves the generation on its own response, so their own save is visible immediately. A plan is
also fenced by its page's cache tags, so a write that names none of them leaves it serving.

Compiled plans are mirrored into `PAGE_KV` so a second isolate does not have to compile them again.
That read is bounded at 8 ms: a KV key a colo already holds answers in 4-5 ms, and one it has not
seen costs 46-140 ms whether it exists or not, which is more than the object hop it would replace.

Measured on a deployed paid worker, one session, one 100,748-byte authenticated page:

| where the answer came from      |          ms to response | cpuTimeMs | wallTimeMs |
| ------------------------------- | ----------------------: | --------: | ---------: |
| `EDGE_PLAN=0`, the object hop   | 10 median, 7 min (n=40) |         1 |         18 |
| a plan in this isolate's memory |  0 median and max, n=57 |         0 |          1 |

## `PRERENDER`

Renders the pages a signed-in visitor is likely to open next, in the background, and keeps their
compiled plans where any isolate can fetch them. Off unless set to `1`. Runs for Drupal, WordPress and
Joomla. Deployed runs of 2026-12-27 measured kept plans on all three; see
[Prerender Lane Measurements](#prerender-lane-measurements).

It uses two Durable Object bindings: `PRERENDER_LANES`, a copy of the site that renders, and `FENCE`,
which holds the plans and runs no PHP.

When a signed-in view misses, the front worker queues the path and returns. The lane drains the
queue from its alarm, renders each page with its effects held (nothing is written to the site, and
no mail or request leaves it), compiles two of the renders into a plan and stores it. Pages linked
from it are queued too. Closing the tab changes nothing.

A kept plan serves from isolate memory for 5 seconds, then the keeper is asked again with one
Durable Object request. It stops serving once any of these happens:

- a save invalidates one of the page's cache tags (any save, for a page with no tags)
- the session signs out, or its user is blocked or changes roles
- a role's permissions change, which ends every plan
- the session goes 48 hours without a view
- the session passes half of its remaining lifetime

Served responses carry `x-cfw-cache: PLAN` and `x-cfw-plan: kept` or `keeper`.

The lane copies the whole site database again after a save or a sign-out, when it next has a page to
render. A stock Drupal site is about 1,070 rows written per copy.

### Prerender Lane Measurements

Deployed, paid account, one throwaway worker per CMS per run, 2026-12-27. Client times include the
network path of the measuring host. Kept plan is served by the front worker and the keeper, with no PHP.

| CMS       | kept plan, client, median (range, n) | kept plan, front CPU | render, client median (n) |
| --------- | ------------------------------------ | -------------------- | ------------------------- |
| Drupal    | 162 ms (137-458, n=12)               | 1 ms                 | 1,993 ms (n=13)           |
| WordPress | 103 ms (42-508, n=18)                | 2 ms                 | 1,385 ms (n=12)           |
| Joomla    | 124 ms (78-542, n=12)                | 1 ms                 | 1,160 ms (n=6)            |

The lane's own job, per render: median CPU of 2.6 s on Drupal and Joomla and 7.7 s on WordPress. Rows
written per job were 1 to 3 on Drupal and 0 on WordPress and Joomla. The interpreter peak on the lane
was 70 to 85 MiB on Drupal, 64 MiB on WordPress and Joomla. The keeper stayed at 25 to 38 MiB.

Memory on the platform meter, not the worker's ledger, is the figure to read. Peak lane object memory on
the meter was 182.0 MiB (Drupal), 219.1 MiB (WordPress) and 209.3 MiB (Joomla). The WordPress lane
still logged two exceeded-memory errors on its first render, and its retries stored the plan.

The numbers and their derivation, including what a job costs on the paid rate card, are in
[Economics](../../impact/economics/index.md#the-prerender-lane-and-continuum).

## `PRIVATE_REPLAY`

On unless `0`. Drupal only.

The object keeps the page each signed-in session was last shown at a path, and answers the next view
of that path from SQL without starting PHP. The reply carries `x-cfw-cache: PRIVATE`. A page is
served only to the session it was rendered for, and only while all of these hold:

- the session row is still in `sessions` and its account is active;
- the session's stored data is byte for byte what it was at the render, so a queued message, a changed
  language or a new CSRF seed renders again;
- none of the account's `user:` tag, its role config tags, `config:core.extension` or
  `config:system.theme` has been invalidated since (the hard tags);
- the page is less than ten minutes old.

When the page's own cache tags have moved, or the page is more than five minutes old, the object
answers with the stored page and starts one re-render of that path for the session behind the reply.
The next view of the path gets the re-render. Nothing waits for it. A hard refresh
(`Cache-Control: no-cache`) always renders.

A form submission drops the kept pages of the session that submitted it. Other sessions keep theirs
and see the change on their next view after the re-render lands. A change to the site that names no
tag, such as a module install or a restore, drops every kept page. Paths under `/user/logout`,
`/user/reset`, `/batch`, `/cron`, `/update.php` and any URL with a `token` are never kept. A banned
address is checked against core's `ban_ip` table.

One view can show content that was since unpublished or edited, for up to ten minutes. A content
change that carries a cache tag reaches other sessions after the first view that sees it, and a
change that carries no tag reaches them when the ten minutes run out or a tag moves.

After a form redirects, the object renders the redirect target behind `waitUntil` and serves that
render to the request that follows, once.

## `PROGRESSIVE`

On unless `0`.

PHP sends nothing until the whole page is built. When a signed-in navigation has waited 500 ms, the
front Worker streams the chrome of the last page this session was shown (its styles, toolbar and
sidebar, with `<main>` empty and scripts removed), then writes the real page over it when it arrives.
Nothing is requested twice. The reply carries `x-cfw-progressive: 1`.

The status line has already been sent by then, so a 403 or 500 arrives as a 200 with the same body,
and a redirect arrives as a script.

Only a `GET` is streamed; a submitted form stays on screen until its answer arrives. Paths under
`/user` are never streamed, because a login or a password change sets a new session cookie, and
neither are `/jsonapi`, `/api`, `/system`, `/batch`, export and download paths, or a path ending in a
file extension. A page with a `Content-Security-Policy` header is never streamed, and neither is one
with no `<main>`.

Only an HTML reply with no attachment header and no CSP is written into the streamed page, because
anything else would be parsed as markup under the site's origin. Such a reply makes the browser ask
again, and the path is not streamed from then on.

## `WORDPRESS_PAGE_CACHE`

A WordPress site answers anonymous page views from the object's stored copy and the shared tiers by
default, the same as Drupal. `0` stores and replays nothing; any other value, or no value, leaves it
on. Drupal never reads it, and it is not on `KV_OVERRIDABLE`: a wrong stored page is a wrong answer,
not a slow site.

A response is stored only when every rule below passes, and each rule is a named row in
`src/wordpress/store-rule.ts` with a test that removes it and shows the case then gets through.

- The request is an anonymous `GET` with no cookie (analytics and consent cookies are dropped first,
  see Cookies), no `Authorization` and none of the headers that
  change a body (`Forwarded`, `X-Forwarded-Server`, `X-Original-URL`, `X-HTTP-Method-Override` and
  similar). `X-Forwarded-Host`, `X-Forwarded-For` and `X-Forwarded-Proto` are not on that list:
  proxies and `wrangler dev` add them, and the pinned origin keeps them out of the body.
- The path is lowercase, has no doubled slash, dot segment or encoded slash, no file extension, no
  `wp-*` first segment and is not under `/search/`. Only the query variables WordPress uses to choose
  a page are allowed, each with a fixed value shape (`p`, `page_id`, `cat`, `tag`, `author`, `paged`,
  `feed` and a few more). Any other variable, such as `s`, `preview` or `replytocom`, refuses the
  path, so a visitor cannot mint a row per value.
- `utm_*`, `fbclid`, `gclid` and the other campaign identifiers are removed from the key and from the
  path PHP renders, and the remaining variables are sorted. Drupal keys the path as sent.
- The response is a 200 with no `Set-Cookie`, no `private`, `no-store` or `no-cache`, and no `Vary`
  but `Accept-Encoding`. A 404 or a redirect is never stored: a 404 is an unbounded key space, and
  `cfw_page` has no `location` column.
- The body is complete (`</html>`, or a feed that starts with `<?xml` and ends in its closing tag),
  has the content type its path implies, carries no nonce, and is not a search or not-found page.
- The render named at least one cache tag, so a write can purge it.

`/wp-json/` and `?rest_route=` are refused. REST collections vary by authentication and some carry
nonces; storing one needs a per-route allow-list, a check that the route is anonymous, and tags per
collection. Sitemaps, `wp-cron.php` and any path under `wp-*` are refused by the same rule, so each
request renders.

### Purges and Stale Copies

A write purges the pages that carry the tags it announced. A write nobody announced purges every
stored page, and structural changes (theme, menus, widgets, core options) do the same by design.

The host checks each run's writes against its announcements, and calls a write nobody announced a
floor purge. For `wp_posts` and `wp_postmeta` it reads the post ids out of the statement when the
`WHERE` clause is a plain conjunction on `ID` or `post_id` (an `=` or an `IN` list), or from the id the
database reports for a single-row insert. Such a write counts as announced only when a `post:<id>` tag
came for every one of those ids, so a tag for one post no longer covers a write to another. Any other
statement shape (an `OR`, a subselect, a join, a different key column, more than 100 ids) falls back
to the table family check: a tag of a family the table feeds covers it.

A post page's previous and next links used to carry the all-posts tag, so any publish purged every
post page. The stock lookup, a published post of the same type ordered by date and then ID, now
carries a tag for the links of its own post instead. Publishing a post, restoring it from the trash
or moving it to a new date announces the links of the two published posts on either side of its new
place, one indexed query each way, and nothing else about those posts. A post that leaves
publication, whether trashed, drafted, made private or deleted, announces nothing extra: every page
that linked to it loaded it and already carries its tag. Equal dates break on ID, as the lookup does.
A lookup limited to the same category or tag, one that excludes terms, one a theme or plugin changed
with a filter, and any other statement shape keep the all-posts tag and purge with every publish.

That narrows the post pages a publish purges to the post, its two neighbours and the pages that
list it. It does not cover everything a post page loads. A new or removed post changes its
category's post count, which purges every page that loaded the category, and a theme that lists
recent posts on its post pages carries the listing tag a publish announces. On those sites a
publish still purges most post pages.

Publishing also sets two flags in post meta, `_pingme` and `_encloseme`, which WordPress's next cron
run clears. No page shows either, so the host announces nothing for them, and it announces nothing
for the option where it records its own cron run. Before this, the cron run that followed a publish
purged about as many pages as the publish had.

A floor purge is still wholesale. The host does not know which listings a post it never saw belongs
to, so it cannot name a smaller set of tags. `/serve-stats` reports `floorPurges` and the tables behind
the last one under `wordpressTags`. A wholesale purge marks every stored page superseded and queues
refills for them.

`NEVER_STALE` and the previous-generation tier of `PAGE_KV` do not apply to WordPress. A trashed or
unpublished post renders a 404 that is never stored, so nothing would replace its old copy in `PAGE_KV`
and the post would stay visible. After a purge the front worker therefore waits for a render. On WordPress the object does not
answer a page marked superseded by a wholesale purge: `AGED_SERVE_MAX_MS` defaults to 0 there, so
the first read of such a page renders it at once. Setting the variable brings back the `AGED`
answer (`x-cfw-cache: AGED`) for that many milliseconds. Drupal keeps its 60 second default.

The aged answer was dropped for WordPress because a render takes seconds and the refill queue runs
in the order it was filled, whatever the visitors ask for. On a local object with a 2.2 second
render and 22 stored pages, a wholesale purge left four read routes stale for 47.0 and 47.8
seconds (n=2); with the aged answer off the same reads were fresh in 10.8 and 10.8 seconds (n=2).

An isolate learns a new generation within its pointer window, so another colo can answer the old page
for a few seconds after a write. With `CACHE_API=off` there is no pointer to share, and an isolate
keeps using the generation it last learned for up to 60 seconds. A request with
`Cache-Control: no-cache`, which a hard refresh sends, skips the stored copies.

### Background Fills and Visitors

A purge queues a refill for every page it removed, and the object works through the queue on its
alarm. A WordPress render takes about half a second and holds the object for all of it, so a request
that arrives in the middle waits, and the alarm used to start the next fill the moment one ended.
After a publish that left a dozen pages queued, a visitor's reads waited for the whole queue to
drain.

The fill batch now yields to the event loop between fills, so a request that arrived during a render
is served before the next fill starts. It also stands aside for `VISITOR_QUIET_MS` (500 ms by
default) after a request reaches the gated lane, which covers the gap between two requests of one
visitor. Two rules keep the queue moving:

- A queued page that a visitor is waiting on is filled at once. Only background pages wait.
- A fill goes through once none has run for ten windows, so a steady stream of requests cannot hold
  the queue back for good.

`0` turns the wait off and leaves only the yield. The pages nobody asked for are filled after the
visitors go quiet, so the queue takes longer to empty than it did.

How long a page can stay stale after the write that purged it depends on how many pages are read,
because the object renders one page at a time. A read of a purged page renders it on the spot, so
the wait is one render per route read, plus one render for a background fill that can start between
two reads: after a quiet period the first alarm firing goes through the visitor wait once. A
publish that reads six routes therefore costs about seven renders. Measured on a local object with
a render slowed to 2.2 seconds, six routes were fresh in 15.4, 15.4, 15.2 and 15.4 seconds (n=4).
The same arithmetic holds for a wholesale purge: four routes read were fresh in 11.0, 11.8 and
11.5 seconds (n=3).

The soak's bound is three seconds per render, one render per route plus one for the slid-in fill,
plus two seconds: 23 seconds for a six-route publish, 17 for a four-route edit or trash, 11 for a
two-route term edit or comment approval. A render takes about 0.6 seconds on a local object and
2.0 to 3.5 seconds on a deployed one. On a deployed object, 800 operations of one seed read the
slowest confirm at 16.1 seconds for a publish (n=18), 14.5 for a trash (n=16), 9.5 for an edit
(n=5), 6.9 for a term edit (n=10) and 6.8 for a comment approval (n=4), each inside its bound. One
theme switch of 20 read 190 seconds, and a transport retry on the site's front page fell inside
that confirm, so it is not counted as a render time. A later 800-operation soak on a deployed object
read the slowest publish at 17.4 seconds (n=18), the slowest theme switch at 15.1 (n=20) and no
transport retry inside a confirm; a render there took 1.1 seconds at the median in the object. Over
a publish's first 12 seconds, 15 of 18 confirms also waited behind one background refill of a page
the confirm did not read, which started about five seconds after the write.

### Validators

A stored page answers with `ETag: "wp-<render time>"`, and a matching `If-None-Match` gets a 304 with
no body. A copy that spool has decorated carries `W/"wp-<render time>"`, and the two forms never
validate each other. A refill changes the render time, so a client holding a purged copy always
fetches. An `AGED` answer carries no validator.

### Cookies

A request is read against three groups of cookie names.

- Login and personal cookies (`wordpress_logged_in_*`, `wordpress_sec_*`, `wordpress_*`,
  `wp-settings-*`, `wp-postpass_*`, `comment_author_*`) make the request authenticated. It renders for
  that visitor, spends the authenticated allowance on the free plan, and is never answered from or
  stored in a shared tier.
- Analytics and consent cookies never change what WordPress renders: Google Analytics (`_ga`,
  `_ga_<id>`, `_gid`, `_gat*`, `_gcl_*`, `__utm*`), `_fbp` and `_fbc`, Hotjar, Matomo, Microsoft
  Clarity, the Cloudflare cookies `__cf_bm`, `_cfuvid` and `cf_clearance`, and the consent cookies of
  GDPR Cookie Consent, Cookiebot, Complianz, CookieYes, OneTrust, Borlabs and Moove. A request that
  carries only these is the anonymous request. The front worker drops them before it asks any tier, so
  the stored page is the one a visitor with no cookie gets, and a visitor with `_ga` and one without
  read and fill the same entry. The names are anchored patterns in `src/ops/meters/auth-budget.ts`, so a
  look-alike such as `_ga_session_admin` stays in the third group.
- Every other name is unclassified. The request is treated as authenticated (no shared tier, no store,
  the allowance applies) because a plugin cookie such as a cart can make the page per visitor.
  `/serve-stats` reports these under `unclassifiedCookies`: the request count, the count per name for
  the first 32 names seen, and the requests whose names did not fit.

An analytics cookie beside a login or an unclassified cookie changes nothing: the request keeps all of
its cookies and stays per visitor. `wordpress_test_cookie` is kept on every request, because
`wp-login.php` fails without it. A consent plugin that reads its own cookie on the server and prints
different markup for it would see no cookie from a visitor who carries only consent cookies, so the
page such a visitor gets is the one a visitor who has not answered the banner gets.
