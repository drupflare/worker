import { ADMIN_HOME_HTML } from '../../site/generated/assets';
import { cmsScreen } from '../../util/cms';
import { actionButtons, dangerItems, operateScript } from './operate';
import { escapeHtml, fill } from './shell';

/** what the recovery page reads from the object; a field is absent when that read failed */
export interface HomeStatus {
	health?: {
		quarantined?: boolean;
		tree?: {
			level: string;
			nodes: { id: string; children?: { state: string }[] }[];
		};
	};
	updb?: { run?: { phase?: string } | null };
	remotes?: readonly { lastError?: string | null }[];
}

function healthLine({ health }: HomeStatus): string {
	if (health?.quarantined) return 'Paused after repeated failures.';
	const level = health?.tree?.level;
	if (level === undefined) return 'Problems are repaired automatically.';
	if (level === 'ok' || level === 'info') return 'Healthy. Problems are repaired automatically.';
	return 'Something needs a look. Press Check Health.';
}

function updatesLine({ health, updb }: HomeStatus): string {
	const phase = updb?.run?.phase;
	if (phase === 'planning' || phase === 'running') return 'A database update is running.';
	if (phase === 'halted') return 'The last database update stopped. See Danger Zone.';
	const waiting =
		health?.tree?.nodes
			.find((n) => n.id === 'reconcile')
			?.children?.filter((c) => c.state === 'owed' || c.state === 'failed').length ?? 0;
	if (waiting === 0) return 'Platform updates apply automatically.';
	return `${waiting} platform ${waiting === 1 ? 'update' : 'updates'} waiting. They apply automatically.`;
}

const mark = (tone: string, icon: string) =>
	`<svg class="i ${tone}" aria-hidden="true"><use href="#i-${icon}"/></svg>`;

/** what needs the owner, by the same reads the cards use */
function needs({ health, updb, remotes }: HomeStatus): string[] {
	return [
		health?.quarantined && 'The site is paused after repeated failures.',
		updb?.run?.phase === 'halted' && 'A database update stopped. See Danger Zone.',
		remotes?.some((r) => r.lastError) &&
			'A connected repository has an error. See Code in the CMS admin.'
	].filter((line): line is string => typeof line === 'string');
}

function needsBlock(status: HomeStatus): string {
	const lines = needs(status);
	if (lines.length === 0) {
		return `<p class="needs">${mark('ok', 'circle-check')}Nothing needs you right now.</p>`;
	}
	return lines
		.map((line) => `<p class="needs">${mark('warn', 'triangle-alert')}${escapeHtml(line)}</p>`)
		.join('');
}

// nothing is claimed about health that could not be read
function verdict({ health }: HomeStatus): string {
	const level = health?.tree?.level;
	const [tone, icon, word] = health?.quarantined
		? ['over', 'circle-x', 'Paused']
		: level === undefined
			? []
			: level === 'ok' || level === 'info'
				? ['ok', 'circle-check', 'Healthy']
				: ['warn', 'triangle-alert', 'Needs a Look'];
	return tone ? `<span class="verdict ${tone}">${mark('', icon!)}${word}</span>` : '';
}

/**
 * The recovery page: what needs the owner, then one card per recovery job, then the restore form and
 * the danger zone. `cms` picks the link to the CMS's own admin, which is where everything else lives.
 */
export function renderHome(status: HomeStatus, cms: string): string {
	const admin = cmsScreen(cms, 'admin');
	return fill(ADMIN_HOME_HTML, {
		KIND: cms === 'wordpress' || cms === 'joomla' ? cms : 'drupal',
		CMS_ADMIN:
			admin === undefined
				? ''
				: `<a class="btn primary" href="${escapeHtml(admin)}" target="_blank" rel="noopener"><svg class="i" aria-hidden="true"><use href="#i-external-link"/></svg>Open CMS Admin</a>`,
		HEALTH: escapeHtml(healthLine(status)),
		UPDATES: escapeHtml(updatesLine(status)),
		HEALTH_ACTIONS: actionButtons('health'),
		DATABASE_ACTIONS: actionButtons('database'),
		BACKUP_ACTIONS: actionButtons('backups', false),
		FIX_ACTIONS: actionButtons('fix'),
		VERDICT: verdict(status),
		NEEDS: needsBlock(status),
		DANGER: dangerItems(),
		SCRIPT: operateScript()
	});
}
