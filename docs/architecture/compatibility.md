# Compatibility

Generated from `docs/compatibility.json` by the corpus lane, which is archived under `archive/scripts/e2e/`. Two lanes wrote it: the
local lane drives each codebase on a drupflare site in `wrangler dev`, and the deployed lane drives
it on a Worker deployed to a Cloudflare account. **verified** means every capability passed in the
local lane at the pinned commit, and **deployed** means they also passed on a deployed Worker. A pass
is `inline` (answered inside the request), `parked` (answered through the park) or `degraded`
(answered with a recorded degradation); `unsupported` was refused with a reason, and `unknown` means
no run asserted it. The website fixtures page reads the same file by the same rule.
A row a codebase cannot verify leaves its count and shows as `-`; the reason is under Notes.

34 codebases: 2 deployed, 11 verified, 6 partial, 3 unsupported, 7 need an upgrade to Drupal 11, 5 pending. WordPress: 16 codebases, 1 verified, 2 partial, 0 unsupported, 13 pending. Joomla: 13 codebases, 0 verified, 1 partial, 0 unsupported, 12 pending.

## Local Runs

| repository | commit | status | last run | install | container build | anon render | auth render | entity crud | form submit | file rw | queue cron | outbound http | update | cache rebuild | config import | module workflow |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [webcms](https://github.com/USEPA/webcms) | `0d7d6150` | needs upgrade | 2026-09-29 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [farmos](https://github.com/farmOS/farmOS) | `414a6713` | pending | never | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [open_social](https://github.com/goalgorilla/open_social) | `dc52b9ad` | needs upgrade | 2026-09-29 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [yusaopeny](https://github.com/YCloudYUSA/yusaopeny) | `745e8798` | verified | 2026-09-29 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [thunder](https://github.com/thunder/thunder-distribution) | `50686db3` | deployed | 2026-09-29 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [varbase](https://github.com/Vardot/varbase) | `4431d589` | 11 of 13 | 2026-12-11 | degraded | inline | inline | inline | inline | inline | inline | degraded | unsupported | inline | inline | unsupported | inline |
| [govcms](https://github.com/govCMS/GovCMS) | `b68803ff` | pending | never | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [herbie](https://github.com/unlcms/project-herbie) | `06881419` | verified | 2026-09-29 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [openculturas](https://github.com/openculturas/openculturas-distribution) | `ce2b54b4` | 12 of 13 | 2026-09-29 | degraded | inline | inline | inline | inline | inline | unsupported | inline | parked | inline | inline | inline | inline |
| [droopler](https://github.com/droptica/droopler) | `eb5b3a4f` | verified | 2026-09-29 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [localgov_microsites](https://github.com/localgovdrupal/localgov_microsites_project) | `4de8403b` | needs upgrade | 2026-09-29 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [essex](https://github.com/essexcountycouncil/essex-intranet-drupal) | `34f325e7` | needs upgrade | 2026-09-29 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [atelier](https://github.com/aincient-labs/atelier-cms) | `717890c5` | 7 of 13 | 2026-09-29 | unsupported | inline | inline | inline | inline | inline | unsupported | unsupported | parked | unsupported | inline | unsupported | unsupported |
| [openintranet](https://github.com/droptica/openintranet) | `15727c10` | verified | 2026-09-29 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [islandora](https://github.com/Islandora/islandora) | `a518aea2` | verified | 2026-09-29 | inline | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [activity_finder](https://github.com/YCloudYUSA/yusaopeny_activity_finder) | `68e11f8e` | verified | 2026-09-29 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [ymca360](https://github.com/YCloudYUSA/yusaopeny_ymca360) | `a21e6bf6` | verified | 2026-09-29 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [strawberryfield](https://github.com/esmero/strawberryfield) | `340a02c0` | unsupported | 2026-11-24 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [fairwell](https://github.com/sealionking/fairwell-drupal) | `f1851b47` | verified | 2026-09-29 | inline | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [entity_reference_integrity](https://github.com/victorstack-ai/drupal-entity-reference-integrity) | `14749753` | unsupported | 2026-09-29 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [migration_example](https://github.com/jigarius/drupal-migration-example) | `171af072` | needs upgrade | 2026-09-29 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [mod-ubercart](https://git.drupalcode.org/project/ubercart.git) | `be5f80b0` | pending | never | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown |
| [panopoly](https://github.com/panopoly/panopoly) | `02a0b59a` | needs upgrade | 2026-12-04 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [commerce_kickstart](https://github.com/commerceguys/commerce_kickstart) | `b75860b6` | pending | never | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown |
| [dkan7](https://github.com/GetDKAN/dkan-drops-7) | `46bb89e3` | pending | never | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown |
| [simple_oauth_21](https://github.com/e0ipso/simple_oauth_21) | `f2b73148` | deployed | 2026-09-29 | inline | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [lagoon_cachebackend](https://github.com/lagoon-examples/drupal-cachebackend) | `dc070ad6` | verified | 2026-09-29 | inline | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [fflch](https://github.com/fflch/drupal) | `75fc28a7` | needs upgrade | 2026-09-29 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [drupalx](https://github.com/nextagencyio/drupalx-project) | `d665d327` | verified | 2026-09-29 | inline | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [varbase_patches](https://github.com/Vardot/varbase-patches) | `6f1d782c` | unsupported | 2026-09-29 | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported | unsupported |
| [mantle2](https://github.com/earth-app/mantle2) | `8d10eff7` | verified | 2026-09-29 | inline | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| stock | `pack` | 10 of 11 | 2026-12-27 | inline | inline | inline | inline | inline | inline | inline | inline | - | - | inline | inline | - |
| stock-standard | `pack` | 10 of 11 | 2026-12-27 | inline | inline | inline | inline | inline | inline | inline | inline | - | - | inline | inline | - |
| stock-minimal | `pack` | 9 of 11 | 2026-12-27 | inline | inline | inline | inline | inline | inline | inline | inline | - | - | inline | unsupported | - |

## Deployed Runs

| repository | commit | date | plan | passed | install | container build | anon render | auth render | entity crud | form submit | file rw | queue cron | outbound http | update | cache rebuild | config import | module workflow |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [farmos](https://github.com/farmOS/farmOS) | `41f6e409` | 2026-09-30 | paid | 13 of 13 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [thunder](https://github.com/thunder/thunder-distribution) | `50686db3` | 2026-09-30 | paid | 13 of 13 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [govcms](https://github.com/govCMS/GovCMS) | `8fbe9c74` | 2026-09-30 | paid | 13 of 13 | degraded | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [simple_oauth_21](https://github.com/e0ipso/simple_oauth_21) | `f2b73148` | 2026-11-23 | free | 13 of 13 | inline | inline | inline | inline | inline | inline | inline | inline | parked | inline | inline | inline | inline |
| [lagoon_cachebackend](https://github.com/lagoon-examples/drupal-cachebackend) | `dc070ad6` | 2026-11-23 | free | 12 of 13 | inline | inline | inline | inline | inline | inline | inline | unsupported | parked | inline | inline | inline | inline |

## WordPress

| repository | commit | status | last run | install | container build | anon render | auth render | entity crud | form submit | file rw | queue cron | outbound http | update | cache rebuild | config import | module workflow |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [bedrock](https://github.com/roots/bedrock) | `c64c80e6` | verified | 2026-12-17 | inline | - | inline | inline | inline | inline | inline | inline | parked | inline | inline | - | inline |
| [pantheon-wordpress-composer](https://github.com/pantheon-systems/wordpress-composer) | `30900e7e` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [underscores](https://github.com/Automattic/_s) | `a783f978` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [hpmv4](https://github.com/Houston-Public-Media/hpmv4) | `146ee073` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [yardinternet-brave](https://github.com/yardinternet/brave) | `f0dcc0f8` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [smededwards-portfolio](https://github.com/smededwards/portfolio) | `6664afa1` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [bedwind](https://github.com/Toms15/bedwind) | `b28e86be` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [sparkpress](https://github.com/sparkbox/sparkpress-wordpress-starter) | `1e55a605` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [vip-go-skeleton](https://github.com/Automattic/vip-go-skeleton) | `05eb1b12` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [timber-starter-theme](https://github.com/timber/starter-theme) | `c3977b75` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [webredone-theme-redone](https://github.com/webredone/theme-redone) | `1b016b92` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [themakercity](https://github.com/WenderHost/themakercity) | `dd9e60fc` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [bedrock-demo-northwind](https://github.com/goranstosic/bedrock-demo) | `0b9fa94d` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| [universsensoriel-store](https://github.com/HassanNdam/universsensoriel) | `fc5b851b` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown |
| stock-wordpress-default | `pack` | 10 of 11 | 2026-12-27 | inline | - | inline | inline | inline | inline | inline | inline | unsupported | inline | inline | - | inline |
| stock-wordpress-bare | `pack` | 10 of 11 | 2026-12-27 | inline | - | inline | inline | inline | inline | inline | inline | unsupported | inline | inline | - | inline |

## Joomla

| repository | commit | status | last run | install | container build | anon render | auth render | entity crud | form submit | file rw | queue cron | outbound http | update | cache rebuild | config import | module workflow |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [stock-joomla-cms-6.2.0](https://github.com/joomla/joomla-cms) | `d7b2268f` | 9 of 10 | 2026-12-26 | inline | - | inline | inline | inline | inline | inline | inline | unsupported | - | degraded | - | inline |
| [legacy-joomla-cms-5.4.112](https://github.com/joomla/joomla-cms) | `b3648130` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [legacy-joomla-cms-4.4.14](https://github.com/joomla/joomla-cms) | `e215057c` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [legacy-joomla-cms-3.10.12](https://github.com/joomla/joomla-cms) | `b0baf82c` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [helix-ultimate](https://github.com/JoomShaper/helix-ultimate) | `7fda9115` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [gantry5-framework](https://github.com/gantry/gantry5) | `68ea512c` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [extly-extension-skeleton-for-joomla](https://github.com/Extly/extension-skeleton-for-joomla) | `503cae23` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [fabrik-3x-legacy](https://github.com/Fabrik/fabrik) | `4c41f4d9` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [phoca-gallery](https://github.com/PhocaCz/PhocaGallery) | `5465c0b1` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [kunena-forum-k7.1](https://github.com/Kunena/Kunena-Forum) | `88f06adb` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [dpcalendar-free](https://github.com/Digital-Peak/DPCalendar-Free) | `04a6110d` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [joomgallery-fork](https://github.com/JoomGalleryfriends/JoomGallery) | `992af512` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |
| [attachments](https://github.com/jmcameron/attachments) | `5b4cee78` | pending | never | unknown | - | unknown | unknown | unknown | unknown | unknown | unknown | unknown | - | unknown | - | unknown |

## Notes

- **webcms**: needs upgrade: core 10.6.15 does not accept Drupal 11; drangler plans the 10 -> 11 upgrade
- **farmos**
  - install: 30/30 registry packages; 1/1 custom uploaded; 0/0 modules enabled; 7 composer patches not applied; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid; migrated: native install, database landed through migrate install, profile and custom code uploaded
  - container build: the container was built on the first boot over the migrated database
  - anon render: / answered 403 (a front page for signed-in users), so /user/login was rendered anonymously
  - entity crud: a term in log_category was created and deleted (the site defines no node type)
  - file rw: written through public:// and read back after the interpreter was dropped; the site has no media image form
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun7zpqu; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **open_social**: needs upgrade: core ^10.5.6 does not accept Drupal 11; drangler plans the 10 -> 11 upgrade
- **yusaopeny**
  - install: 165/167 registry packages; 1/1 custom uploaded; 0/0 modules enabled; 21 composer patches not applied; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid; migrated: native install, database landed through migrate install, profile and custom code uploaded; installed without demo content: the demo import instantiates openy_prgf_class_location's block, which type-hints t...
  - container build: the container was built on the first boot over the migrated database
  - anon render: / answered 404 (a front page set to content this install does not carry), so /user/login was rendered anonymously
  - auth render: the administrator accepted /admin/openy/terms-and-conditions, which the site puts in front of every admin page, before the probes
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun8y4gc; drained to phase complete, with no unit to run
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **thunder**
  - install: migrated: native install, database landed through migrate install, profile and custom code uploaded; 56/56 registry packages; 1/1 custom uploaded; 0/0 modules enabled; 4 composer patches not applied; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid
  - container build: the container was built on the first boot over the migrated database
  - file rw: written through public:// and read back after the interpreter was dropped; the site has no media image form
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun5ft5g; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **varbase**
  - install: 212/213 registry packages; 1/1 custom uploaded; 0/0 modules enabled; 71 composer patches not applied; 1 not enabled on the site, skipped: drupal/mcp_server_oauth; 8 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid; migrated: native install, database landed through migrate install, profile and custom code uploaded; built with relaxed constraints (drupal/core-composer-...
  - container build: the container was built on the first boot over the migrated database
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - queue cron: cron ran and the log records it, but the Run cron post answered 500: no message on the page
  - outbound http: Try Again Try Again in a Moment The site restarted while answering this request.; 37 5xx answers in the run: 0 with the growth-refused header, 2 with the object-reset page, 35 neither; 2 with the object-reset header, 0 with the rolled-back header
  - update: prepared run rmxijsi1a; drained to phase complete
  - cache rebuild: the flush POST: x-cfw-rolled-back none, x-cfw-retried none
  - config import: import answered 200, confirm 200, read 200; class="messages-list"> Error message | class="messages__content"> 1 error has been found: Paste your configuration here | class="messages-list"> Error message | class="messages__content"> 2 errors have been found: Configuration type Paste your configuration here; reasons: The configuration cannot be imported because it failed validation for the follow...
  - module workflow: /admin/reports/status, /admin/config
- **govcms**
  - install: migrated: native install, database landed through migrate install, profile and custom code uploaded; 103/103 registry packages; 1/1 custom uploaded; 0/0 modules enabled; 9 composer patches not applied; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid
  - container build: the container was built on the first boot over the migrated database
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun5hii8; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **herbie**
  - install: 109/112 registry packages; 46/46 custom uploaded; 0/0 modules enabled; 26 composer patches not applied; 3 not enabled on the site, skipped: drupal/entity_share_cron, drupal/salesforce, drupal/theme_per_user; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid; migrated: native install, database landed through migrate install, profile and custom code uploaded; installe...
  - container build: the container was built on the first boot over the migrated database
  - entity crud: no content type or vocabulary; a user account was created and deleted
  - file rw: written through public:// and read back after the interpreter was dropped; the site has no media image form
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun7hwwa; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **openculturas**
  - install: 107/107 registry packages; 1/1 custom uploaded; 0/0 modules enabled; 64 composer patches not applied; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid; migrated: native install, database landed through migrate install, profile and custom code uploaded; installed from its own config/sync with sqlite added to core.extension (the export came from MySQL) and its modera...
  - container build: the container was built on the first boot over the migrated database
  - anon render: / answered 404 (a front page set to content this install does not carry), so /user/login was rendered anonymously
  - file rw: upload answered 200 and no media row names the file; class="messages-list"> Error message | class="messages__content"> Name field is required.; flagged fields: name[0][value]
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun837kb; drained to phase complete, with no unit to run
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **droopler**
  - install: migrated: native install, database landed through migrate install, profile and custom code uploaded; 48/48 registry packages; 2/2 custom uploaded; 0/0 modules enabled; 5 composer patches not applied; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid; its recipe assumes node's body field storage, which Drupal 11 ships only in core's page_content_type recipe, so that ...
  - container build: the container was built on the first boot over the migrated database
  - entity crud: no content type or vocabulary; a user account was created and deleted
  - file rw: written through public:// and read back after the interpreter was dropped; the site has no media image form
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun5itz0; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **localgov_microsites**: needs upgrade: core ^10.0 does not accept Drupal 11; drangler plans the 10 -> 11 upgrade
- **essex**: needs upgrade: core 10.3.13 does not accept Drupal 11; drangler plans the 10 -> 11 upgrade
- **atelier**
  - install: 4 failed: aincient_audit: upload failed: uploading 25 blob(s) drangler: rolled back: Symfony\Component\DependencyInjection\Exception\ServiceNotFoundException: The service "aincient_audit.meta_reader" has a dependency on a non-existent service "aincient_pages.metatags". | aincient_chat: upload failed: uploading 52 blob(s) uploading 15 blob(s) drangler: rolled back: Symfony\Component\DependencyIn...
  - container build: the container was built on the first boot over the migrated database
  - anon render: / answered 404 (a front page set to content this install does not carry), so /user/login was rendered anonymously
  - file rw: upload answered 500 and no media row names the file; no message on the page; log: {"cfw":"php","level":"warn","severity":4,"channel":"access denied","message":"Path: /user/1. Drupal\\Core\\Http\\Exception\\CacheableAccessDeniedHttpException: The 'access user profiles' permission is required. in Drupal\\Core\\Routing\\AccessAwareRouter->checkAccess() (line 114 of /drupal/core/lib/
  - queue cron: the run answered 303; no message on the page; the log has no Cron run completed entry
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: the run halted: requirements-error: core reports requirement errors: {"aincient_assistant_ui-aincient_chat":"AIncient assistant-ui requires this module.","aincient_brand-aincient_pages":"AIncient Brand requires this module.","invalid_module":"Array"}
  - config import: import answered 200, confirm 200, read 200; no message on the page | no message on the page; posted 343 characters into a form with fields config_type, config_name, import, custom_entity_id, form_build_id, form_token, form_id, op
  - module workflow: /admin/reports/status answered 500: The website encountered an unexpected error. Try again later.; /admin/config answered 500: The website encountered an unexpected error. Try again later.; log: {"cfw":"php","level":"error","severity":3,"channel":"php","message":"Drupal\\Component\\Plugin\\Exception\\PluginNotFoundException: The \"aincient_block_fragment\" plugin does not exist. Valid plugin ID...
- **openintranet**
  - install: migrated: native install, database landed through migrate install, profile and custom code uploaded; 107/109 registry packages; 1/1 custom uploaded; 0/0 modules enabled; 6 composer patches not applied; 2 not enabled on the site, skipped: drupal/ckeditor5_allowed_html, drupal/other_view_filter; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid
  - container build: the container was built on the first boot over the migrated database
  - entity crud: no content type or vocabulary; a user account was created and deleted
  - file rw: written through public:// and read back after the interpreter was dropped; the site has no media image form
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun56u79; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **islandora**
  - container build: the container was rebuilt by the enable
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun57fwt; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: routes from its routing file: /admin/config/islandora, /admin/config/islandora/core, /admin/reports/islandora/rdf_mappings, /media/delete_with_files, /node/delete_with_media
- **activity_finder**
  - install: 165/167 registry packages; 1/1 custom uploaded; 0/0 modules enabled; 21 composer patches not applied; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid; migrated: native install, database landed through migrate install, profile and custom code uploaded
  - container build: the container was built on the first boot over the migrated database
  - anon render: / answered 404 (a front page set to content this install does not carry), so /user/login was rendered anonymously
  - auth render: the administrator accepted /admin/openy/terms-and-conditions, which the site puts in front of every admin page, before the probes
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun8z8ua; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: routes from its routing file: /af/get-data, /admin/openy/settings/activity-finder, /af/more-info
- **ymca360**
  - install: 165/167 registry packages; 1/1 custom uploaded; 0/0 modules enabled; 21 composer patches not applied; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid; migrated: native install, database landed through migrate install, profile and custom code uploaded
  - container build: the container was built on the first boot over the migrated database
  - anon render: / answered 404 (a front page set to content this install does not carry), so /user/login was rendered anonymously
  - auth render: the administrator accepted /admin/openy/terms-and-conditions, which the site puts in front of every admin page, before the probes
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun8xtry; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: routes from its routing file: /admin/config/system/yusaopeny-ymca360, /admin/config/system/yusaopeny-ymca360/settings, /admin/config/system/yusaopeny-ymca360/locations-mapping
- **strawberryfield**
  - install: enabling strawberryfield was refused: The configuration name "search_api_solr.solr_field_type.dense_vector_field_768_und_9_0_0" does not match the ID "dense_vector_field_768_und" at /drupal/core/lib/Drupal/Core/Config/ConfigInstaller.php:432; 5 config files carry an id that differs from their file name (search_api_solr.solr_field_type.dense_vector_field_512_und_9_0_0.yml has id dense_vector_fie...
  - container build, anon render, auth render, entity crud, form submit, file rw, queue cron, outbound http, update, cache rebuild, config import, module workflow: blocked by install: enabling strawberryfield was refused: The configuration name "search_api_solr.solr_field_type.dense_vector_field_768_und_9_0_0" does not match the ID "dense_vector_field_768_und" at /drupal/core/lib/Drupal/Core/Config/ConfigInstaller.php:432; 5 config files carry an id that differs from their file n
- **fairwell**
  - container build: the container was rebuilt by the enable
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun5c5m4; drained to phase complete, with no unit to run
  - config import: system.site was imported from YAML and read back
  - module workflow: routes from its routing file: /admin/config/content/node-export-json-md, /admin/config/content/divoblog-api, /api/divoblog/index
- **entity_reference_integrity**
  - install: enabling entity_reference_integrity was refused: Class "Drupal\\entity_reference_integrity\\Controller\\IntegrityReportController" does not exist at /drupal/core/lib/Drupal/Core/Entity/EntityResolverManager.php:136; upstream defect: the routing file names its controller with doubled backslashes inside a single-quoted YAML string, and native PHP 8.5 with the same Composer autoloader refuses the ...
  - container build, anon render, auth render, entity crud, form submit, file rw, queue cron, outbound http, update, cache rebuild, config import, module workflow: blocked by install: enabling entity_reference_integrity was refused: Class "Drupal\\entity_reference_integrity\\Controller\\IntegrityReportController" does not exist at /drupal/core/lib/Drupal/Core/Entity/EntityResolverManager.php:136
- **migration_example**: needs upgrade: core 8.x does not accept Drupal 11; drangler upgrades from Drupal 10 only, so move it from Drupal 8 to 10 first
- **panopoly**: needs upgrade: core 7.x does not accept Drupal 11; drangler upgrades from Drupal 10 only, so move it from Drupal 7 to 10 first
- **simple_oauth_21**
  - container build: the container was rebuilt by the enable
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun6p14u; drained to phase complete, with no unit to run
  - config import: system.site was imported from YAML and read back
  - module workflow: routes from its routing file: /admin/config/people/simple_oauth/oauth-21
- **lagoon_cachebackend**
  - install: 2/2 registry packages; 0/0 custom uploaded; 0/0 modules enabled; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid
  - container build: the project enables no module, so the container is the one the first boot built
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun5eihh; drained to phase complete, with no unit to run
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **fflch**: needs upgrade: core 9.1.0 does not accept Drupal 11; drangler upgrades from Drupal 10 only, so move it from Drupal 9 to 10 first
- **drupalx**
  - install: migrated: native install, database landed through migrate install, profile and custom code uploaded; 71/72 registry packages; 2/2 custom uploaded; 0/0 modules enabled; 1 not enabled on the site, skipped: drupal/ai_provider_amazeeio; 0 rows written by the delivery (free allows 100,000 a day); run with PLAN=paid
  - container build: the container was built on the first boot over the migrated database
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun5zt41; drained to phase complete, with no unit to run
  - config import: system.site was imported from YAML and read back
  - module workflow: /admin/reports/status, /admin/config
- **varbase_patches**: not a site: varbase_patches is a composer plugin that patches other packages at install time
- **mantle2**
  - container build: the container was rebuilt by the enable
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - queue cron: cron ran from the administration form and the log records Cron run completed
  - outbound http: the update check fetched from the registry through the parked fetch
  - update: prepared run rmun5em03; drained to phase complete
  - config import: system.site was imported from YAML and read back
  - module workflow: routes from its routing file: /openapi, /swagger-ui, /v2/hello, /v2/info, /v2/motd, /v2/users
- **stock**
  - outbound http: not verifiable; the stock pack enables no module that makes an outbound call, so the parked path has nothing to drive
  - update: not verifiable; the stock pack has no installed release to update from, so there is no update to run
  - module workflow: not verifiable; the stock pack enables no module, so there is no module workflow to score
- **stock**
  - install: claimed by /firstrun with an admin password the object minted; the password is not recorded
  - container build: the baked row (486077 bytes) is in place and no rebuild job opened
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - queue cron: cron ran from the administration form
  - cache rebuild: the flush POST: x-cfw-rolled-back none, x-cfw-retried abort
  - config import: system.site was imported from YAML and read back
  - baked claim: the claim did not finish in one invocation: warm skipped in 12 ms; consistency skipped in 7 ms; claim answered 200 in 5554 ms after 1 hold(s); 1 5xx answers in the run: 0 with the growth-refused header, 1 with the object-reset page, 0 with x-cfw-busy (slice lease or admission), 0 with x-cfw-degrade (read-only meter), 0 with x-cfw-rebuild (container rebuild hold), 0 neither; 1 with the object-re...
- **stock-standard**
  - outbound http: not verifiable; the standard profile enables no module that makes an outbound call, so the parked path has nothing to drive
  - update: not verifiable; the standard profile database has no installed release to update from, so there is no update to run
  - module workflow: not verifiable; the standard profile database enables no module beyond its profile set, so there is no module workflow to score
- **stock-standard**
  - install: claimed by /firstrun with an admin password the object minted; the password is not recorded
  - container build: the baked row (486077 bytes) is in place and no rebuild job opened
  - file rw: a multipart image upload through the media form was stored and read back byte for byte
  - queue cron: cron ran from the administration form
  - cache rebuild: the flush POST: x-cfw-rolled-back none, x-cfw-retried abort
  - config import: system.site was imported from YAML and read back
  - baked claim: the claim did not finish in one invocation: warm skipped in 15 ms; consistency skipped in 9 ms; claim answered 200 in 7852 ms after 1 hold(s); 1 5xx answers in the run: 0 with the growth-refused header, 1 with the object-reset page, 0 with x-cfw-busy (slice lease or admission), 0 with x-cfw-degrade (read-only meter), 0 with x-cfw-rebuild (container rebuild hold), 0 neither; 1 with the object-re...
- **stock-minimal**
  - outbound http: not verifiable; the minimal profile enables no module that makes an outbound call, so the parked path has nothing to drive
  - update: not verifiable; the minimal profile database has no installed release to update from, so there is no update to run
  - module workflow: not verifiable; the minimal profile database adds no module to its profile set and drupflare, so there is no module workflow to score
- **stock-minimal**
  - install: claimed by /firstrun with an admin password the object minted; the password is not recorded
  - container build: the baked row (372437 bytes) is in place and no rebuild job opened
  - entity crud: no content type or vocabulary; a user account was created and deleted
  - file rw: written through public:// and read back after the interpreter was dropped; the site has no media image form
  - queue cron: cron ran from the administration form
  - cache rebuild: the flush POST: x-cfw-rolled-back none, x-cfw-retried abort
  - config import: import answered 200, confirm 200, read 200; no message on the page | no message on the page; reasons: ; posted 356 characters into a form with fields config_type, config_name, import, custom_entity_id, form_build_id, form_token, form_id, op
  - baked claim: the claim did not finish in one invocation: warm skipped in 9 ms; consistency skipped in 5 ms; claim answered 200 in 1105 ms after 2 hold(s)
- **bedrock**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **bedrock**
  - install: claim answered an owner token (not printed); login 302 with a logged-in cookie; no packages named by bedrock, so none delivered
  - anon render: GET / 200 after 0 redirect(s); <meta name="generator" content="WordPress 7.1.4"; x-cfw-cache RENDER
  - auth render: final /wp-admin/ 200 after 0 redirect(s); dashboard body class index-php
  - entity crud: post 6: created 201 and read back the title; updated 200 and read back the new title; deleted (force) and read 404 after
  - form submit: anonymous comment on post 1 answered 302 to #comment-2; admin REST read returns it with the text sent (status hold)
  - file rw: media upload 201; /wp-content/uploads/2026/12/cfw-rig-ef3a7a98.png read back 68 bytes, equal to the upload
  - queue cron: future post 9 scheduled 3 s out; wp-cron.php answered 200; the post reads publish afterwards
  - outbound http: dotorg test good, label "Can communicate with WordPress.org"; park installed, 2 park trip(s) in this call; x-cfw-cache RENDER; second check (oEmbed, not decided on): 404, code "oembed_invalid_url"
  - update: plugin classic-editor: install 1.7.0, update to 1.6.7, rollback to 1.7.0; each active version read back from GET /wp-packages
  - cache rebuild: edit to post 1 answered 200; anonymous read showed the new title after 812 ms (bound 8000 ms); x-cfw-cache RENDER before the edit, RENDER on the fresh answer
  - module workflow: classic-editor: active, then deactivated, then active; plugins row class and the options-writing.php field (classic-editor-replace) read at each state
- **pantheon-wordpress-composer**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **underscores**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **hpmv4**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **yardinternet-brave**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **smededwards-portfolio**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **bedwind**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **sparkpress**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **vip-go-skeleton**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **timber-starter-theme**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **webredone-theme-redone**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **themakercity**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **bedrock-demo-northwind**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **universsensoriel-store**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **stock-wordpress-default**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **stock-wordpress-default**
  - install: claim answered an owner token (not printed); login 302 with a logged-in cookie; no packages named by stock-wordpress-default, so none delivered
  - anon render: GET / 200 after 0 redirect(s); <meta name="generator" content="WordPress 7.1.4"; x-cfw-cache RENDER
  - auth render: final /wp-admin/ 200 after 0 redirect(s); dashboard body class index-php
  - entity crud: post 5: created 201 and read back the title; updated 200 and read back the new title; deleted (force) and read 404 after
  - form submit: anonymous comment on post 1 answered 302 to #comment-2; admin REST read returns it with the text sent (status hold)
  - file rw: media upload 201; /wp-content/uploads/2026/12/cfw-rig-5bab7682.png read back 68 bytes, equal to the upload
  - queue cron: future post 8 scheduled 3 s out; wp-cron.php answered 200; the post reads publish afterwards
  - outbound http: WordPress says: Could not reach WordPress.org. Communicating with the WordPress servers is used to check for new versions, and to both install and update WordPress core, themes or plugins. Error Your site is unable to reach WordPress.org at 172.29; park absent (probed false, last {"state":"done","trips":0}), 0 park trip(s); x-cfw-cache RENDER; second check (oEmbed, not decided on): 200, title "...
  - update: plugin classic-editor: install 1.7.0, update to 1.6.7, rollback to 1.7.0; each active version read back from GET /wp-packages
  - cache rebuild: edit to post 1 answered 200; anonymous read showed the new title after 693 ms (bound 8000 ms); x-cfw-cache RENDER before the edit, HIT on the fresh answer
  - module workflow: classic-editor: active, then deactivated, then active; plugins row class and the options-writing.php field (classic-editor-replace) read at each state
- **stock-wordpress-bare**
  - container build: not verifiable; WordPress has no compiled container; the pack and the boot image are not a build step the lane drives
  - config import: not verifiable; WordPress has no config sync
- **stock-wordpress-bare**
  - install: claim answered an owner token (not printed); login 302 with a logged-in cookie; no packages named by stock-wordpress-bare, so none delivered
  - anon render: GET / 200 after 0 redirect(s); <meta name="generator" content="WordPress 7.1.4"; x-cfw-cache RENDER
  - auth render: final /wp-admin/ 200 after 0 redirect(s); dashboard body class index-php
  - entity crud: post 5: created 201 and read back the title; updated 200 and read back the new title; deleted (force) and read 404 after
  - form submit: anonymous comment on post 1 answered 302 to #comment-2; admin REST read returns it with the text sent (status hold)
  - file rw: media upload 201; /wp-content/uploads/2026/12/cfw-rig-57362c50.png read back 68 bytes, equal to the upload
  - queue cron: future post 8 scheduled 3 s out; wp-cron.php answered 200; the post reads publish afterwards
  - outbound http: WordPress says: Could not reach WordPress.org. Communicating with the WordPress servers is used to check for new versions, and to both install and update WordPress core, themes or plugins. Error Your site is unable to reach WordPress.org at 172.29; park absent (probed false, last {"state":"done","trips":0}), 0 park trip(s); x-cfw-cache RENDER; second check (oEmbed, not decided on): 200, title "...
  - update: plugin classic-editor: install 1.7.0, update to 1.6.7, rollback to 1.7.0; each active version read back from GET /wp-packages
  - cache rebuild: edit to post 1 answered 200; anonymous read showed the new title after 694 ms (bound 8000 ms); x-cfw-cache RENDER before the edit, RENDER on the fresh answer
  - module workflow: classic-editor: active, then deactivated, then active; plugins row class and the options-writing.php field (classic-editor-replace) read at each state
- **stock-joomla-cms-6.2.0**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **stock-joomla-cms-6.2.0**
  - install: claim, then login answered 303; no extension to install
  - anon render: GET / 200 with the Joomla generator tag; Cache-Control private, no-store; x-cfw-cache RENDER; a guest session cookie
  - auth render: login answered 303 with a session cookie; /administrator/index.php 200 with cpanel-modules
  - entity crud: article 1: saved and listed with its title; article.apply answered 303 and the next page says "Article saved."; the edit form answered 200; updated and listed with the new title; article.apply answered 303 and the next page says "Article saved."; the edit form answered 200; trashed, deleted; the list no longer shows it
  - form submit: the site login form posted (303); profile.save answered 303 and the edit form reads the new name back
  - file rw: a 1x1 RGB PNG of 69 bytes, plain base64, with mediatypes=0,1,2,3 (the media manager's default; the API's own default is images only); the upload answered 200 with the X-CSRF-Token header and the listing returns the same bytes
  - queue cron: task 2 shortened to 1 minute and saved ("Item saved."); the lazy runner answered 1 time(s) and the scheduler logs went from 0 to 1 run row(s)
  - outbound http: update.find answered 303 to /administrator/index.php?option=com_installer&view=update; the update view says "Could not fetch update information, enable system debug mode for further information." and lists 0 row(s); Joomla reports that the fetch failed and names no reason
  - cache rebuild: before: _media_version 1, language 5 (6 items); deleteAll answered 303 to http://localhost:8861/administrator/index.php?option=com_cache&view=cache, the next page says "All cache group(s) have been cleared."; after: _media_version 1, language 5 (6 items); the count did not fall and a group a page request does not write is still listed: the clear and the refill share one request pair, so this vi...
  - module workflow: quickicon extension update plugin: listed enabled, then disabled, then restored
- **legacy-joomla-cms-5.4.112**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **legacy-joomla-cms-4.4.14**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **legacy-joomla-cms-3.10.12**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **helix-ultimate**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **gantry5-framework**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **extly-extension-skeleton-for-joomla**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **fabrik-3x-legacy**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **phoca-gallery**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **kunena-forum-k7.1**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **dpcalendar-free**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **joomgallery-fork**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync
- **attachments**
  - container build: not verifiable; Joomla has no compiled container
  - update: not verifiable; core and extension update run as host operations that are not built for Joomla (docs/architecture/joomla.md Not Built)
  - config import: not verifiable; Joomla has no config sync

## Deployed Notes

Rows that did not pass on the deployed Worker.

- **lagoon_cachebackend**
  - queue cron: the run answered 503; no message on the page; the log has no Cron run completed entry
