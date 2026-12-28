# Reproducing Thunder

Rebuild the Thunder result on your own machine: install the distribution, land its database in the worker, and claim the site. [Thunder](https://github.com/thunder/thunder-distribution) is one of the Verified codebases on the [fixtures page](https://drupflare.com/fixtures). You need git, bun, Docker, and PHP 8.3 or later with composer.

## Set Up the Worker

Install drangler, and hydrate the worker so it can run:

```sh
bun add -g @drupflare/drangler
mkdir ~/drupflare && cd ~/drupflare
git clone https://github.com/drupflare/worker
cd worker && bun install && bun run hydrate
```

## Install Thunder

Install Thunder the way a server already runs it. The database is a SQLite file inside the project:

```sh
composer create-project thunder/thunder-project ~/thunder --stability dev --no-interaction
cd ~/thunder
vendor/bin/drush site:install thunder --db-url=sqlite://sites/default/files/.ht.sqlite \
  --account-name=admin --account-pass=change-me -y
```

The fixture pins the profile at commit `50686db`. To match it exactly, check that commit out of `thunder-distribution` and copy it over `~/thunder/docroot/profiles/contrib/thunder` before the install.

## Land the Database and Start the Worker

```sh
cd ~/drupflare/worker
drangler migrate install --db ~/thunder/docroot/sites/default/files/.ht.sqlite --repack
drangler dev --port 8787
```

## Claim the Site and Send the Code

In a second terminal, claim the site, then send the packages and the profile:

```sh
cd ~/drupflare/worker
drangler site claim http://localhost:8787 --title Thunder
export DRUPFLARE_OWNER_TOKEN=<the owner token the claim printed>
drangler build --project ~/thunder --site http://localhost:8787 --yes
drangler modify upload --dir ~/thunder/docroot/profiles/contrib/thunder --site http://localhost:8787 --yes
drangler site updb http://localhost:8787 --steps 200 --no-snapshot --yes
```

Then open `http://localhost:8787/`. Thunder sets its front page to the login form, so you land on `/user/login`; sign in as `admin` with the password the claim printed. `/admin/modules` lists Thunder's modules as enabled, `/node/add/article` creates content, and `/admin/reports/status` shows the site's requirements. `drangler status http://localhost:8787` reports the same site from the command line.

## The Recorded Fixture Runs

The scored record for Thunder came from a fixture lane that ran all of the steps above, with the drangler repository beside the worker, and then scored the 13 capabilities. The lane is archived under `archive/scripts/e2e/` and does not run from this repository. Its row is in `docs/architecture/compatibility.md` and `docs/compatibility.json`.

The stock pack has its own record. That fixture deployed the shipped pack with no upload and claimed it the way a first visitor does. Its claim is scored on the `baked claim` row, and its container build on `container build`. The claim's wall is in the row note. `stock` was not in the schedule, and its three exempt rows, `outbound http`, `update` and `module workflow`, need a module or a profile the stock pack does not carry.

The lane also drove WordPress and Joomla codebases through the same 13 capability rows. Only the install row asserted anything for them: it claimed the site and checked the administrator login. Every other row read `unknown` with the note `row driver not built`. The WordPress fixture was judged on 11 rows and the Joomla fixture on 10. Some rows do not apply to a CMS. WordPress has no compiled container and no config sync, so `container build` and `config import` were left out. Joomla also left out `update`, because its core and extension updates run as host operations. The corpus files in `config/` give each reason.

The results are written to `docs/compatibility.json` under each fixture's id, with a `cms` field. `docs/architecture/compatibility.md` carries a table per CMS with the same columns, and a row the CMS does not have shows `-`.
