# Reproducing Panopoly

This page records the Panopoly run: [Panopoly](https://github.com/panopoly/panopoly), a Drupal 7 distribution, built the way its packaging does, installed with Drupal 7's own installer, and its modules delivered to the worker through anachron. The lane that ran it is archived under `archive/scripts/e2e/` and does not run from this repository. The record it wrote is `docs/compatibility-anachron.json`.

## How the Lane Treats a Drupal 7 Fixture

A corpus entry with `install: d7-docker` is a Drupal 7 distribution. `config/corpus-anachron.yml` sets it for Panopoly, so only a run with `--anachron` drove it. A run without that flag recorded the core refusal.

The lane did three things in order:

1. It builds the site in the `corpus-native-d7` image (PHP 7.4, Drush 8, MariaDB). `drush make` builds core from `drupal-org-core.make`, the profile is copied in, and `drupal-org.make` is built into the profile directory. A download that no longer exists is logged and skipped, and the record names it.
2. It runs `drush site-install` and reads the front page and the admin pages from the installed site. That is the control: a Drupal 7 site the distribution's own installer produced.
3. It copies the profile with an `.info.yml` beside every `.info` file (`anachron/bin/convert-info.php`), then uploads and enables each module the native site had enabled, dependencies first, with the delivery step the other module fixtures use.

A Drupal 7 module whose machine name is also a Drupal 11 core module (`views`, `media`, `link`) is not uploaded, because it would shadow the core module. The record names each one and lists the delivered modules that depend on them. Those modules still run their own hooks; pages they build through the missing Views, media or link API are refused, not mapped.

The runs used `CORPUS_PLAN=paid`. The worker defaults to `PLAN=free`, and on a free-plan local site, delivering Panopoly's 71 modules drove the driver's daily rows meter past 100 percent and put the site into read-only mode. That happened in eight runs, at 171.9 to 213.8 percent, and the outbound http row names it. Each of those runs also logged 28 to 31 server errors, and its config import and cache rebuild rows failed without naming the guard. The one paid-plan run had no such note. The figure is the driver's own, read from the row note, and it was not checked against a named allowance.

The native site was built in `native/panopoly` under `CORPUS_NATIVE_DIR`. The build downloaded about 100 projects, and a rerun reused the finished install.

The install row in the record carries the control's page statuses, the downloads that failed, and how many modules were delivered.
