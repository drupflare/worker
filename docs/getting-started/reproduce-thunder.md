# Reproducing Thunder

Rebuild the Thunder result on your own machine: install the distribution, land its database in the worker, and score it. [Thunder](https://github.com/thunder/thunder-distribution) is one of the Verified codebases on the [fixtures page](https://drupflare.com/fixtures). You need git, bun, Docker, and PHP 8.3 or later with composer.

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

## Run the Fixture

The fixture run does all of this with one command, and scores the 13 capabilities afterwards:

```sh
cd ~/drupflare/worker
CORPUS_PLAN=paid bun scripts/e2e/corpus/lane.ts --repo=thunder --keep
```

It needs Docker running and the drangler repository cloned beside the worker (`git clone https://github.com/drupflare/drangler ~/drupflare/drangler`). The dev server it starts is at `http://localhost:8840`. Thunder's native build lands in `native/thunder`, the scored row is written to `docs/architecture/compatibility.md` and `docs/compatibility.json`, and `--keep` leaves the site's state under `/tmp/cfw-corpus-thunder-*` so you can start it again and look around.

## Run the Stock Pack

The `stock` fixture deploys the shipped pack with no upload and claims it the way a first visitor does. Its claim is scored on the `baked claim` row, and its container build on `container build`. The claim's wall is in the row note, and each phase is printed as a `[lane-phase]` line on stderr.

The deployed run writes beside the local record of the same fixture, so run the local lane once first:

```sh
cd ~/drupflare/worker
bun scripts/e2e/corpus/lane.ts --repo=stock
```

Then deploy and drive it on a Cloudflare account:

```sh
bun scripts/e2e/certify.ts --fixture=stock --plan=free --out=<dir>
```

The run needs `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in the environment, and it tears the throwaway worker down when it finishes.

`stock` is not in `config/corpus-certify.yml`, so the schedule does not run it. Its three exempt rows are `outbound http`, `update` and `module workflow`, which need a module or a profile the stock pack does not carry.

## Run a WordPress or Joomla Codebase

The corpus lane drives WordPress and Joomla codebases through the same 13 capability rows as Drupal. The row drivers are still being built. Today a run is local only, and the install row is the only one that asserts anything: it claims the site and checks the administrator login. Every other row reads `unknown` with the note `row driver not built`.

```sh
cd ~/drupflare/worker
bun scripts/e2e/corpus/lane.ts --cms=wordpress --repo=bedrock
bun scripts/e2e/corpus/lane.ts --cms=joomla --repo=stock-joomla-cms-6.2.0
```

`--cms` picks the corpus file, `config/wp-corpus.yml` or `config/joomla-corpus.yml`, and `--repo` names one fixture in it. The run needs `--repo`. It refuses `--rows`, because it drives every row. It also refuses `--deployed`: WordPress deploys through `scripts/wp/plugin-drive.ts` until its row drivers land, and Joomla has no deployed harness yet.

Each run boots a worker under `wrangler dev` with `CMS` set to the chosen CMS. The result goes into `docs/compatibility.json` under the fixture's id, with a `cms` field. `docs/architecture/compatibility.md` gets a WordPress or Joomla table after the Drupal one, with the same columns. A row the CMS does not have shows `-`.

Some rows do not apply to a CMS, so the lane does not count them. WordPress leaves out `container build`, because it has no compiled container, and `config import`, because it has no config sync. Joomla leaves out `container build`, `config import` and `update`. Core and extension updates run as host operations, and Joomla's are not built yet. The corpus file gives each reason. A WordPress fixture is judged on 11 rows and a Joomla fixture on 10.
