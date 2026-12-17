# WordPress Packages

A WordPress site keeps `DISALLOW_FILE_MODS` on, so no dashboard screen installs, updates, deletes or uploads a plugin or theme, and none updates core. The code tree is a packed, read-only layer with nowhere for a request to write. A maintainer still adds, updates and rolls back plugins and themes, and none of it needs an engineer on the day: the host does it as a staged operation behind the owner token.

## What a Maintainer Does

| change                    | what to do                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| add a plugin or theme     | add its slug, version, archive digest, licence and declared PHP version to `config/wp-plugins.yml`, deploy, then `POST /wp-packages?op=install&slug=<slug>` |
| update one                | pin the new version in the same file, deploy, then `POST /wp-packages?op=install&slug=<slug>&version=<version>`                                             |
| undo an update            | `POST /wp-packages?op=rollback&slug=<slug>`; a second call undoes the rollback                                                                              |
| remove one                | deactivate it in the dashboard, then `POST /wp-packages?op=delete&slug=<slug>`; `rollback` brings it back                                                   |
| update WordPress core     | deliver a new WordPress pack (see Core Updates); nothing in the dashboard does it                                                                           |
| see what changed and when | `GET /wp-packages` lists the delivered packages, the receipts and the pinned registry                                                                       |

Activating and deactivating stay in the dashboard, through WordPress's own `activate_plugin()` path. Delivery makes the files available; switching a plugin on is the site owner's decision.

## The Registry

`config/wp-plugins.yml` is the trust anchor. Each package lists its kind, licence and one entry per pinned version with the SHA-256 of its archive and the PHP version it declares. `bun run gen:config` compiles it into `src/wordpress/generated/packages.ts`, and `gen:config:check` fails when the two disagree. Nothing outside the file is ever downloaded, and no request parameter waives the digest.

The archive comes from `downloads.wordpress.org` through the outbound guard, redirects included. Its SHA-256 must equal the pin. The main file's `Version` header must equal the pinned version and its `Requires PHP` header must equal the declared one, so a pin that misdescribes its archive is refused.

WordPress.org publishes no checksum for a plugin archive: a `.sha1` and a `.md5` beside `classic-editor.1.7.0.zip` both answered 404 (measured with HTTP HEAD requests, 2026-11-21). The pin is therefore recorded by whoever adds the version, from an archive they fetched and read.

### What a Mirror Would Change

The default is this registry reading from wordpress.org, with no mirror built. A mirror under our control would store each archive after review and serve it from a stable address, so an update would no longer wait on wordpress.org being reachable or on a deploy: the pin list could live beside the mirror and change at runtime. It would also remove the dependence on wordpress.org keeping an old version online. It costs a reviewed publishing step per release and a store to keep. Which one ships is Gregory's decision.

## Staged Operations and Receipts

An install streams the archive and checks it as it arrives. Each file is written as a row under a generation the manifest does not name yet. After the last byte the digest and the package header are checked. A refusal at any point removes those rows, and the version mounted before the call stays mounted. The commit is one Durable Object transaction: the manifest, the sealed integrity records and the receipt. Rows of a generation the manifest does not name are removed by the next delivery, which cleans up after a crash. A second delivery of the same package is refused while one is in progress.

A package keeps two generations, the active one and the previous one. The next boot mounts the active generation over the base tree, one file at a time on first open, and drops any folder of the same name from the pack first, so a file the new version no longer ships is gone too. Each file is hashed against its sealed record when it is first opened on a claimed site, and a file that does not match reads as empty.

Every operation leaves a receipt: the operation, the package, the version and archive digest before and after, the file count and a note. Receipts are rows in `cfw_wp_receipt`, newest first on `GET /wp-packages`, and `POST /wp-packages` calls are recorded in the owner audit log.

| operation  | receipt says                                                           |
| ---------- | ---------------------------------------------------------------------- |
| `install`  | no earlier version, the pinned version and digest                      |
| `update`   | the active version and digest replaced, and the new ones               |
| `rollback` | the version it left and the one it restored                            |
| `delete`   | the version removed, and that the package's uninstall hook was not run |

### Uninstall Hooks Are Refused

Delete does not run a package's `uninstall.php` or its `register_uninstall_hook` callback. WordPress runs those only when it deletes the files itself, which this site never lets it do, and the host will not run code a package chooses with write access to every table at removal time. The package's options and tables stay, which also lets `rollback` restore a working package. The receipt carries the note. Delete refuses a package that WordPress still has active, because the next request would fail on a missing file.

## Archive Rules

Every archive is held to these rules as it streams. Names, types, sizes and the entry count are judged from each local header before its data is read. A deflated file is fed to the inflater in small slices and stops at its declared size, so a header that understates its data fails within one slice of the limit. The end of the archive must agree with the entries: the central directory is compared with each local header, and the symlink and device rules run there, because only the central directory carries file types. The budgets are chosen values, not measured ones.

| rule                      | refused                                                                  | why                                                                                           |
| ------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `path-traversal`          | a `..` segment                                                           | a file written outside the package folder                                                     |
| `absolute-path`           | a name starting with `/`                                                 | the same                                                                                      |
| `drive-letter`            | a name starting with `C:`                                                | the same, on a Windows-made archive                                                           |
| `backslash`               | a backslash in a name                                                    | some tools read it as a separator                                                             |
| `invalid-name`            | an empty name, a control character, or a name that is not UTF-8          | names must be unambiguous                                                                     |
| `symlink`                 | a unix symlink entry                                                     | it can point a later read at any file                                                         |
| `device-entry`            | a device, pipe or socket entry                                           | nothing a plugin ships should be one                                                          |
| `duplicate-name`          | the same name twice                                                      | which one wins depends on the reader                                                          |
| `case-collision`          | names that differ only in case                                           | the same file on a case-insensitive reader                                                    |
| `encrypted`               | an encrypted entry                                                       | it cannot be checked                                                                          |
| `unsupported-compression` | any method except stored and deflate                                     | only those two are read                                                                       |
| `zip64`, `not-a-zip`      | zip64, a multi-disk archive, a truncated or malformed one                | the reader does not trust what it cannot parse                                                |
| `overlap`                 | two entries sharing bytes                                                | the overlapping-entry bomb                                                                    |
| `data-descriptor`         | a file whose sizes follow its data (flag bit 3)                          | the sizes cannot be checked before the data; no registry archive uses one                     |
| `too-many-entries`        | more than 10,000 entries                                                 | each file is a row written; 10 percent of the free plan's daily rows                          |
| `entry-too-large`         | a file over 2,000,000 bytes expanded                                     | a row holds at most 2,199,995 bytes; chunk rows are not built                                 |
| `expanded-too-large`      | more than 64 MiB expanded in total                                       | storage; the largest registry package expands to 38.9 MB                                      |
| `delivery-budget`         | a delivery still running 20 seconds after its first byte                 | the invocation's wall time, which includes the download; a chosen value until a deployed read |
| `ratio`                   | expansion over 100 to 1, per file above 64 KiB and for the whole archive | a bomb; legitimate text and images stay well under it                                         |
| `size-mismatch`           | a header whose size differs from the data                                | the header cannot be trusted to bound the work                                                |
| `layout`                  | not exactly one top-level folder named for the package                   | the folder is the package's identity                                                          |
| `php-outside-folder`      | a PHP file beside the folder                                             | it would sit where WordPress loads from                                                       |

Hidden paths and `node_modules` are left out and listed as skipped. The central directory names are the only ones used; a local header that disagrees is ignored.

## Core Updates

Core is part of the packed tree, so a core update is a new WordPress pack delivered by the platform, not a write to the tree. This page does not build that delivery for WordPress. What exists: the pack and its reconciliation for the Drupal path, and the host's pack build for WordPress (`bun run assets:wordpress`). Delivering a new WordPress pack to a running site is not built.

The dashboard says so on every screen that could have offered a write:

- `update-core.php`, `update.php`, `plugin-install.php` and `theme-install.php` answer with 200 and a page that names the running version, says the files are read-only, and points to `/wp-packages`. They carry no form and no button.
- WordPress's own notice for an available update is removed, since it tells a user without the update capability to notify an administrator. An administrator sees one line instead: the available version, and that the platform applies core updates.
- Site Health replaces its core version test with one that reports the same facts, with status `recommended` when a newer version is known.

The version check still runs on WordPress's schedule through the outbound budget, so the offer shown is the real one.

## Multisite Is Refused

WordPress Multisite is not supported. Each site has its own database and one pinned address, so one WordPress install cannot hold a network of sites. Create a separate site for each.

- The boot never defines `MULTISITE`, `WP_ALLOW_MULTISITE` or any network constant.
- `network.php` (Network Setup) answers 501 with the refusal. `wp-signup.php`, `wp-activate.php` and `wp-admin/network/` answer the same.
- The config builder refuses a constant set through its `constants` input if it is `MULTISITE`, `WP_ALLOW_MULTISITE`, `SUBDOMAIN_INSTALL`, `DOMAIN_CURRENT_SITE`, `PATH_CURRENT_SITE`, `SITE_ID_CURRENT_SITE`, `BLOG_ID_CURRENT_SITE`, `NOBLOGREDIRECT` or `SUNRISE`, in any letter case. Nothing passes `constants` yet; the input exists so the refusal is enforced where an owner-set constant would enter.

## Tested With Classic Editor

Classic Editor 1.6.7 and 1.7.0 are pinned in the registry and run through a local `wrangler dev` site in a browser spec (`tests/e2e/browser/wordpress/site.pw.ts`). The spec installs 1.7.0 through `/wp-packages`, activates it from the Plugins screen, and checks that `post-new.php` shows the classic editor in place of the block editor. It then installs 1.6.7 as an update, rolls back to 1.7.0, and deactivates the plugin to bring the block editor back. The archive is fetched from wordpress.org by the site and is not stored in the repository. After an activation the browser lands on the Plugins list without an `activate=true` parameter in the address, so the spec reads the row class and the notice instead; the cause is not yet traced.

## Driving a Plugin Set

`scripts/wp/plugin-drive.ts` delivers a named set to one site, activates each plugin from the Plugins screen, and sends the probes for each one.

```sh
bun scripts/wp/plugin-drive.ts --plugins=woocommerce --dry
bun scripts/wp/plugin-drive.ts --plugins=contact-form-7,wp-mail-smtp --local
bun scripts/wp/plugin-drive.ts --plugins=contact-form-7,wp-mail-smtp --deployed --account=paid --name=cfw-wp-0a1b2c3d
```

`--dry` sends HEAD requests to the archive URLs and nothing else. It prints each pinned version and digest, the archive size, and the steps it would send. Delivery streams the archive as it arrives and applies no archive cap, so the size is printed without a verdict. The entry and expanded checks read the streamed delivery's limits (10,000 entries, 64 MiB expanded, `src/wordpress/zip-stream.ts`), not the buffered reader's 1,500 entries and 20 MiB. The expanded size and the entry count need the archive itself, so only a run reads them.

`--deployed` needs `--name=cfw-wp-<8 hex>` and `--account=paid` or `--account=student`. It deploys a throwaway through `runDeployed()`, drives it, reads the Observability events, and tears it down with the same inventory diff the WordPress harness makes. `--local` drives a `wrangler dev` site and reads no events.

Each archive is fetched from its pinned URL and refused on a digest mismatch before the site is contacted. The worker downloads the archive again on `/wp-packages`, so a run fetches each one twice.

The guards:

- `--row-ceiling=<n>`, default 400000. After each step the drive reads `rowsToday` from `/serve-stats`. Past the ceiling it stops and tears the throwaway down.
- `--max-minutes=<n>`, default 45. The same check on the drive's own wall clock. It does not count the deploy settle or the four-minute Observability wait.

Every step prints a line with the running `rowsToday` total.

Every plugin gets three probes: the front page, the dashboard signed in, and the plugin's row on the Plugins screen marked active.

These steps are the plugin drive's own checks: claim, deliver, login, activate, front, admin, listed, and the plugin-specific probes. They are not the corpus lane's 13 capability rows (install, container build, anonymous render, authenticated render, entity CRUD, form submit, file read and write, queue cron, outbound HTTP, update, cache rebuild, config import, module workflow). `config/wp-corpus.yml` lists the same 13 names for WordPress, but no lane drives them yet, so a WordPress result from this script is not a corpus result. The script also has probes for WooCommerce, Elementor, Contact Form 7, WP Mail SMTP, Easy Digital Downloads, Yoast SEO, BuddyPress and WP Super Cache, keyed by slug in a table, each with the line of plugin source that justifies its route. WooCommerce's Action Scheduler table is `<prefix>actionscheduler_actions`, so the prefix is part of the name.

The Contact Form 7 create sends `context: save`. The plugin stores a form only when the request carries that context (`includes/rest-api.php:204-207`, `includes/contact-form-functions.php:358`). Without it the answer carries `id: null` and nothing is saved, which is what the first deployed run returned. A create that returns no id fails, and the feedback step is skipped with `skipped: create-form returned no id`.

The feedback probe posts the submission as `multipart/form-data`. The route answers 415 to any other payload (`includes/rest-api.php:336-345`), and the first deployed run got that 415 from a form-encoded body. The probe records the `status` and `message` fields of the answer. Any status the plugin reports passes, so `mail_sent`, `validation_failed` and `mail_failed` all do. A non-2xx answer fails with its code, and a 2xx answer with no `status` fails. `mail_sent` means the plugin handed the message to the host mail path, which queues it (`src/ops/mail/index.ts:4`). It does not mean the message arrived.

The mail readings run twice: `mail-before` ahead of the feedback POST and `mail-record` after it. Comparing the two shows whether the outbox counts moved. A refusal before acceptance leaves `mailQueue` and `mailFailed` unchanged, and a loss after acceptance moves one of them. Each reading takes three things, with every address cut to its domain. The Site Health info screen's "Outgoing mail" row gives the transport, the queue depth and the failures after acceptance (`src/Wp/mu/drupflare-host/health.php:208`). `/serve-stats` gives `mailQueue`, the rows in `cfw_mail_queue`, and `mailFailed`, the count and last error (`src/do/stats.ts:282-284`). The WP Mail SMTP debug-events tab holds only what WP Mail SMTP writes from its own mailers (`src/MailCatcherTrait.php:345`, `:471`), so it does not hold a host refusal.

A refusal before acceptance is not stored where the drive can read it. The host raises each one through `wp_mail_failed` (`src/Wp/mu/drupflare-host/mail.php:172-176`), with the messages for inline images, a missing Worker, an invalid From, no recipient, an unreadable or oversized attachment, and a relay that does not accept the message. Only the inline-image case also calls `Degradation::record` (`mail.php:209-212`). `Degradation` keeps its entries in memory for one boot and logs them through `cfwLog` (`src/Degradation.php:48`). Until the host writes the reason to a ledger, a run can read that the message was refused, but not why.

The Easy Digital Downloads probes create a download through `wp/v2/edd-downloads`, add it to the cart with `edd_action=add_to_cart`, and read the Orders screen for a database error. The Yoast SEO probes check the head marker, the sitemap index and one child sitemap as `text/xml`, the sitemap line in `robots.txt`, the `yoast/v1` REST namespace and the SEO dashboard.

The BuddyPress probes read two directory pages, `/members/` and `/activity/`, by their titles (`bp-core/bp-core-functions.php:936-953`). Their slugs come from the component names (`bp-core/bp-core-functions.php:909`). Both answered 200 on the first deployed run, which was one run. The groups page is not probed: groups is not among the default components (`bp-core/bp-core-update.php:184-190`), so a fresh install never creates `/groups/`. The REST namespace is `buddypress/v1`: `bp_rest_version()` defaults to `v1` (`bp-core/bp-core-rest-api.php:118-130`). The probes read `/wp-json/buddypress/v1/members` and post an activity item to `/wp-json/buddypress/v1/activity` as the signed-in admin (`bp-activity/classes/class-bp-rest-activity-endpoint.php:369-380`, `:479-520`). The create answer is an array with the new item first (`:455-460`), and the probe reads the id from that item. The Activity admin screen, `admin.php?page=bp-activity`, lists the `bp_activity` table from `bp-core/admin/bp-core-admin-schema.php:126`. BuddyPress schedules one daily hook, `bp_activity_akismet_delete_old_metadata`, only when an activity post goes through Akismet (`bp-activity/classes/class-bp-akismet.php:569-624`), so the drive has no cron probe for it.

The admin probe follows same-site redirects with the cookie jar, up to five hops, and judges the page it lands on. The first admin request after BuddyPress activation is a 302 to `options-general.php?page=bp-components&hello=buddypress`, set off by a 30-second transient the activation writes (`bp-core/bp-core-update.php:1100-1115`, `bp-core/admin/bp-core-admin-functions.php:376-404`). A redirect to another host is refused and the host is named. The step detail records each Location header and never a cookie. The first run did not record Location, so the redirect that Contact Form 7 sends on the same probe is unverified.

The WP Super Cache probe reads `options-general.php?page=wpsupercache` for a 200, and it records every line of that page that names a write or permission problem in the step detail (`inc/admin-ui.php:34`, `:151-153`). That record is what the rig reports about whether `wp-content` is writable. Activation writes `wp-content/advanced-cache.php`, `wp-content/wp-cache-config.php`, the `wp-content/cache/` tree and a `WP_CACHE` line in `wp-config.php`, and it schedules one `wp_cache_add_site_cache_index` event ten seconds later (`inc/lifecycle.php:89-110`, `:354-375`, `:521`, `:579-620`; `wp-cache.php:93`, `:118`). The cache-hit markers, `<!-- Dynamic page generated in N seconds. -->` and `<!-- super cache -->`, are added only when caching is on (`wp-cache-phase2.php:2557-2574`, `:2640`, `:2840`). The sample config ships with `$cache_enabled = false` (`wp-cache-config-sample.php:12`). The drive has no step that turns caching on, so it does not probe the markers. It also does not follow the delete-cache link, which carries a nonce read from the settings page (`inc/cache-files.php:294`).

Two things the probes cannot show. Elementor does not register `_elementor_data` with `show_in_rest`, so a REST write of that meta may be dropped, and the Elementor probe records whether it was echoed. The harness has no SMTP transport, so WP Mail SMTP sends with its default mailer. The Yoast sitemap routes need permalinks flushed, and the `robots.txt` line appears only while `enable_xml_sitemap` is on, which is its default. Whether the Yoast dashboard's first paint reads the indexable tables is not established from source. Under Easy Digital Downloads the cron probe runs the Action Scheduler queue unless `edd_use_action_scheduler` returns false. None of the Easy Digital Downloads or Yoast SEO routes has run against a site.

Before streaming, the buffered reader refused 27 of the 64 plugins pinned in `config/wp-plugins.yml` on 2026-12-16, under the caps of 1,500 entries, 20 MiB compressed and 20 MiB expanded. The table below is that run. It stopped at the first rule each plugin broke, so a plugin can break more than one.

Read through the streaming reader on 2026-12-16 (`proxy, node, 2026-12-16`), 51 of the 64 plugins pass. The other 13 each hold a file over the 2,000,000-byte entry cap: duplicator, elementor, ewww-image-optimizer, fluentform, give, google-analytics-for-wordpress, jetpack, mailpoet, post-smtp, translatepress-multilingual, ultimate-member, woocommerce and wordfence. In the same proxy, the live heap stays near the archive's size plus the node baseline for every one of ten archives measured, three runs each. The process RSS peak in run 1 is above the buffered reader's for nine of ten archives, by 7 to 77 MiB, and below it for jetpack. The streaming wall time is about double the buffered one (woocommerce 484 ms against 262 ms). The platform meter has not been read for this change. A deployed read needs one delivery of WooCommerce and Jetpack on a throwaway, reading the meter and the resets per invocation as the WordPress census does.

| Plugin                                 | Version | Rule that refused first | Measured         | Cap              |
| -------------------------------------- | ------- | ----------------------- | ---------------- | ---------------- |
| advanced-custom-fields                 | 6.8.12  | expanded-too-large      | 30,533,769 bytes | 20,971,520 bytes |
| backwpup                               | 5.7.9   | too-many-entries        | 5,214 entries    | 1,500 entries    |
| duplicator                             | 5.2.0   | too-many-entries        | 2,426 entries    | 1,500 entries    |
| easy-digital-downloads                 | 3.7.3   | too-many-entries        | 5,121 entries    | 1,500 entries    |
| elementor                              | 4.4.2   | archive-too-large       | 24,825,930 bytes | 20,971,520 bytes |
| event-tickets                          | 5.31.2  | too-many-entries        | 5,863 entries    | 1,500 entries    |
| ewww-image-optimizer                   | 8.9.2   | entry-too-large         | 3,150,384 bytes  | 2,000,000 bytes  |
| fluentform                             | 6.2.17  | entry-too-large         | 2,322,267 bytes  | 2,000,000 bytes  |
| give                                   | 4.20.0  | archive-too-large       | 41,240,030 bytes | 20,971,520 bytes |
| google-analytics-for-wordpress         | 11.3.0  | entry-too-large         | 3,199,737 bytes  | 2,000,000 bytes  |
| google-site-kit                        | 1.193.0 | too-many-entries        | 2,342 entries    | 1,500 entries    |
| jetpack                                | 16.4    | archive-too-large       | 33,067,984 bytes | 20,971,520 bytes |
| mailpoet                               | 5.46.0  | too-many-entries        | 5,712 entries    | 1,500 entries    |
| ninja-forms                            | 3.16.2  | expanded-too-large      | 38,914,236 bytes | 20,971,520 bytes |
| post-smtp                              | 4.0.4   | archive-too-large       | 22,091,620 bytes | 20,971,520 bytes |
| the-events-calendar                    | 6.18.5  | too-many-entries        | 4,848 entries    | 1,500 entries    |
| translatepress-multilingual            | 3.4.1   | entry-too-large         | 3,541,858 bytes  | 2,000,000 bytes  |
| ultimate-member                        | 2.14.3  | entry-too-large         | 4,356,474 bytes  | 2,000,000 bytes  |
| updraftplus                            | 1.26.16 | too-many-entries        | 1,877 entries    | 1,500 entries    |
| w3-total-cache                         | 2.11.1  | too-many-entries        | 6,020 entries    | 1,500 entries    |
| woocommerce                            | 11.3.1  | too-many-entries        | 6,351 entries    | 1,500 entries    |
| woocommerce-pdf-invoices-packing-slips | 6.0.1   | expanded-too-large      | 21,904,893 bytes | 20,971,520 bytes |
| wordfence                              | 9.1.1   | entry-too-large         | 3,401,659 bytes  | 2,000,000 bytes  |
| wordpress-seo                          | 28.9    | too-many-entries        | 2,459 entries    | 1,500 entries    |
| wp-smushit                             | 4.3.7   | expanded-too-large      | 21,136,811 bytes | 20,971,520 bytes |
| wp-statistics                          | 14.17.1 | too-many-entries        | 1,740 entries    | 1,500 entries    |
| wpforms-lite                           | 2.0.5.2 | too-many-entries        | 5,586 entries    | 1,500 entries    |

Contact Form 7 6.2.6, WP Mail SMTP 4.10.5, BuddyPress 14.5.7 and WP Super Cache 3.1.5 pass the caps, and so do Easy Digital Downloads and Yoast SEO under the streaming reader (the buffered reader refused both). WooCommerce, Elementor and Jetpack are refused by the streaming reader. A refused delivery answers 409 with the rule in the body (`src/do/routes/wordpress-packages.ts:50`), and the drive skips that plugin's activation and probes. No deployed or local run has recorded that answer yet.

## What Is Not Built

- A dashboard button for any of this. The operations exist behind the owner route and are tested.
- Delivering a new WordPress core pack to a running site.
- A mirror of wordpress.org.
- Deployed readings of any of it: the rows and CPU a delivery and a boot with an overlay cost on a deployed object are not measured.
