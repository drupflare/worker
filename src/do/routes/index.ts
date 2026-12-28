import type { SitePhpDurableObject } from '../../site-do';
import { prerenderSyncRoute } from '../prerender-copy';
import { audit } from './audit';
import { oidc, oidcsetup, ownercheck, recoverToken, rotatetoken } from './auth';
import { cron } from './cron';
import {
	ai,
	backend,
	capability,
	driver,
	drupal,
	httpdrain,
	mb,
	nativefetch,
	php,
	probe,
	sql,
	tcp
} from './diagnostics';
import { file } from './file';
import { armfill, assembleRoute, bump, fill, invalidate, plan, shell, sweep } from './fill';
import { bootphase, heap, opcache } from './heap';
import { ladder } from './ladder';
import {
	adminpassword,
	dbconsole,
	deployment,
	extensions,
	firstrun,
	health,
	ledgergc,
	migrate,
	ops,
	originRoute,
	reconcile,
	recycle,
	strataconfig,
	stratastore,
	themedefault,
	uninstall,
	updb
} from './lifecycle';
import { cfoauth, mailonboard } from './mail';
import { writechanges, writemark } from './mark';
import { offloaded } from './offloaded';
import { exportRoute, pitr, restore } from './owner';
import {
	enable,
	filebytes,
	files,
	git,
	githook,
	install,
	installable,
	installLock,
	modify,
	moduleasset
} from './packages';
import { rebuild } from './rebuild';
import { rebuildState } from './rebuild-state';
import { replica } from './replica';
import { restoreParts } from './restore-parts';
import { queue, serve, serveStats } from './serve';
import { spool } from './spool';
import { wppackages } from './wordpress-packages';
import { mirror, savenode, txnprobe, writes, writeworkload } from './writes';

/** a Durable Object route handler */
export type Route = (site: SitePhpDurableObject, request: Request, url: URL) => Promise<Response>;

/** the object's `/__` routes by path */
export const ROUTES: Record<string, Route> = {
	'/__backend': backend,
	'/__opcache': opcache,
	'/__php': php,
	'/__heap': heap,
	'/__bootphase': bootphase,
	'/__probe': probe,
	'/__origin': originRoute,
	'/__deployment': deployment,
	'/__health': health,
	'/__updb': updb,
	'/__reconcile': reconcile,
	'/__mailonboard': mailonboard,
	'/__oidc': oidc,
	'/__oidcsetup': oidcsetup,
	'/__cfoauth': cfoauth,
	'/__git': git,
	'/__modify': modify,
	'/__githook': githook,
	'/__audit': audit,
	'/__spool': spool,
	'/__ownercheck': ownercheck,
	'/__recover-token': recoverToken,
	'/__pitr': pitr,
	'/__restore': restore,
	'/__restore-parts': restoreParts,
	'/__offloaded': offloaded,
	'/__file': file,
	'/__export': exportRoute,
	'/__installable': installable,
	'/__install': install,
	'/__install-lock': installLock,
	'/__wp-packages': wppackages,
	'/__replica': replica,
	'/__prerender-sync': (site, request) => prerenderSyncRoute(site, request),
	'/__writemark': writemark,
	'/__writechanges': writechanges,
	'/__writes': writes,
	'/__mirror': mirror,
	'/__moduleasset': moduleasset,
	'/__filebytes': filebytes,
	'/__files': files,
	'/__enable': enable,
	'/__rebuild': rebuild,
	'/__cron': cron,
	'/__ops': ops,
	'/__firstrun': firstrun,
	'/__capability': capability,
	'/__nativefetch': nativefetch,
	'/__tcp': tcp,
	'/__ai': ai,
	'/__httpdrain': httpdrain,
	'/__mb': mb,
	'/__serve': serve,
	'/__savenode': savenode,
	'/__writeworkload': writeworkload,
	'/__invalidate': invalidate,
	'/__bump': bump,
	'/__fill': fill,
	'/__plan': plan,
	'/__assemble': assembleRoute,
	'/__shell': shell,
	'/__sweep': sweep,
	'/__queue': queue,
	'/__serve-stats': serveStats,
	'/__rebuild-state': rebuildState,
	'/__migrate': migrate,
	'/__armfill': armfill,
	'/__recycle': recycle,
	'/__ladder': ladder,
	'/__ledger-gc': ledgergc,
	'/__strata-config': strataconfig,
	'/__strata-store': stratastore,
	'/__uninstall': uninstall,
	'/__theme-default': themedefault,
	'/__rotate-token': rotatetoken,
	'/__db-console': dbconsole,
	'/__admin-password': adminpassword,
	'/__extensions': extensions,
	'/__txnprobe': txnprobe,
	'/__sql': sql,
	'/__driver': driver,
	'/__drupal': drupal
};
