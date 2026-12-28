import {
	ADMIN_DANGER_ITEM_HTML,
	ADMIN_OPERATE_JS,
	ADMIN_OPERATE_ROW_HTML
} from '../../site/generated/assets';
import { escapeHtml, fill, LOGIN_PATH } from './shell';

/** where on the recovery page a button lives */
export type OperateArea = 'health' | 'database' | 'backups' | 'fix' | 'danger';

/** one owner action, and what pressing it does */
export interface OperateAction {
	/** the owner route, as the front worker maps it */
	path: string;
	label: string;
	/** what it does, in one sentence a site owner can act on */
	detail: string;
	area: OperateArea;
	/** extra query the button sends, e.g. `action=run` */
	query?: string;
	/** true when the route only acts on a POST */
	post?: boolean;
	/** true when it changes the site */
	writes: boolean;
	/** the question asked first */
	confirm?: string;
}

/** every owner route with a button; data, so the page and its test read the same list */
export const OPERATE_ACTIONS: readonly OperateAction[] = [
	{
		path: '/health',
		label: 'Check Health',
		detail: 'Looks for repeated failures and anything paused.',
		area: 'health',
		writes: false
	},
	{
		path: '/reconcile',
		label: 'Update Now',
		detail: 'Applies the next platform update without waiting.',
		area: 'health',
		query: 'action=run',
		post: true,
		writes: true
	},
	{
		path: '/updb',
		label: 'Update Database',
		detail: 'Runs the database updates your modules are waiting on.',
		area: 'database',
		query: 'action=prepare',
		post: true,
		writes: true,
		confirm: 'Update the database? The site shows a maintenance page while it runs.'
	},
	{
		path: '/updb',
		label: 'Show Update Log',
		detail: 'What the last database update did.',
		area: 'database',
		writes: false
	},
	{
		path: '/pitr',
		label: 'Check Restore Range',
		detail: 'Confirms how far back the database can be restored.',
		area: 'backups',
		writes: false
	},
	{
		path: '/invalidate',
		label: 'Clear Cache',
		detail: 'Every page is rebuilt as visitors ask for it.',
		area: 'fix',
		writes: true
	},
	{
		path: '/queue',
		label: 'Show Waiting Pages',
		detail: 'Pages waiting to be rebuilt, and any that keep failing.',
		area: 'fix',
		writes: false
	},
	{
		path: '/armfill',
		label: 'Restart Page Builder',
		detail: 'Use it when waiting pages stop being built.',
		area: 'fix',
		writes: true
	},
	{
		path: '/bump',
		label: 'Discard Stored Pages',
		detail: 'Drops every stored page at once. Stronger than Clear Cache.',
		area: 'fix',
		writes: true
	},
	{
		path: '/updb',
		label: 'Undo Database Update',
		detail: 'Puts back the update records from before a stopped update.',
		area: 'danger',
		query: 'action=rollback',
		post: true,
		writes: true,
		confirm: 'Undo the stopped database update?'
	},
	{
		path: '/queue',
		label: 'Drop Waiting Pages',
		detail: 'Empties the waiting list. Use it when the site keeps restarting.',
		area: 'danger',
		query: 'action=drop',
		writes: true,
		confirm: 'Drop every waiting page? They are rebuilt on the next visit.'
	},
	{
		path: '/migrate',
		label: 'Reload Starter Data',
		detail: 'Resumes loading the database the site was created with.',
		area: 'danger',
		writes: true,
		confirm: 'Reload the starter data into this database?'
	}
];

const inArea = (area: OperateArea) => OPERATE_ACTIONS.filter((a) => a.area === area);

/** the icon on each button, by its label */
const ICONS: Readonly<Record<string, string>> = {
	'Check Health': 'heart-pulse',
	'Update Now': 'refresh-cw',
	'Update Database': 'database',
	'Show Update Log': 'history',
	'Check Restore Range': 'history',
	'Clear Cache': 'eraser',
	'Show Waiting Pages': 'list',
	'Restart Page Builder': 'rotate-ccw',
	'Discard Stored Pages': 'trash-2',
	'Undo Database Update': 'rotate-ccw',
	'Drop Waiting Pages': 'list-x',
	'Reload Starter Data': 'database'
};

const button = (a: OperateAction, kind: string) =>
	fill(ADMIN_OPERATE_ROW_HTML, {
		ICON: ICONS[a.label] ?? 'play',
		KIND: kind,
		PATH: escapeHtml(a.path),
		QUERY: escapeHtml(a.query ?? ''),
		METHOD: a.post ? 'POST' : 'GET',
		CONFIRM: escapeHtml(a.confirm ?? ''),
		OFF: '',
		LABEL: escapeHtml(a.label)
	});

/** the buttons of one card; the first is the primary one unless the card already has one */
export function actionButtons(area: OperateArea, lead = true): string {
	return inArea(area)
		.map((a, i) => button(a, lead && i === 0 ? 'primary' : 'soft'))
		.join('');
}

/** the danger zone's items, each with its sentence and a risk button */
export function dangerItems(): string {
	return inArea('danger')
		.map((a) =>
			fill(ADMIN_DANGER_ITEM_HTML, {
				TONE: 'warn',
				ICON: ICONS[a.label] ?? 'play',
				LABEL: escapeHtml(a.label),
				DETAIL: escapeHtml(a.detail),
				BUTTON: button(a, 'risk')
			})
		)
		.join('');
}

/** the script behind every action button and the restore form */
export function operateScript(): string {
	return fill(ADMIN_OPERATE_JS, { LOGIN_PATH });
}
