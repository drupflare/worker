import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import {
	BASE_URL,
	expect,
	gotoPage,
	loginAsAdmin,
	ownerToken,
	signInToSurface,
	SITE,
	test
} from './utils/fixtures';

/**
 * The owner's screens, driven the way an operator drives them.
 *
 * `/_cfw` is the recovery page for when the CMS is down; code, packages, mail and sign-in are screens
 * in the Drupal admin, drawn by the module's `js/owner-panel.js` from the owner routes. What the route
 * level cannot see is whether that script is served, attaches, and reaches the routes with the cookie.
 *
 * `PW_DIAGNOSTICS` opens the owner routes without a credential in this lane, so a signed-out panel is
 * driven by answering its request with the 401 a real deployment gives. `/_cfw` is gated either way.
 */

const SURFACE = '/_cfw';

const SCREENS = {
	code: '/admin/config/drupflare/code',
	packages: '/admin/modules/drupflare',
	mail: '/admin/config/drupflare/mail',
	signin: '/admin/config/drupflare/sign-in',
	ops: '/admin/config/development/drupflare-ops',
	status: '/admin/config/drupflare/status'
} as const;

const panel = (page: Page) => page.locator('[data-cfw-panel]');

/** the card on the recovery page that holds the button, where its answer is printed */
const cardOf = (page: Page, label: string) =>
	page.locator('[data-card]', { has: page.getByRole('button', { name: label, exact: true }) });

/** both credentials: Drupal's session for the page, the owner cookie for the panel's requests */
async function signInAsOwner(page: Page): Promise<void> {
	await loginAsAdmin(page);
	await signInToSurface(page);
}

test.describe('the recovery page and its credential', () => {
	test('refuses a visitor who has not signed in, and says where to', async ({ page }) => {
		const res = await page.goto(SURFACE);
		expect(res?.status()).toBeLessThan(400);
		await expect(page).toHaveURL(/\/_cfw\/login/);
		await expect(page.locator('#token')).toBeVisible();
		await expect(page.getByRole('link', { name: 'Sign Out' })).toHaveCount(0);
	});

	test.describe('a refused credential', () => {
		// the 401 is the assertion, and chromium logs one console error per non-2xx response
		test.use({ refusals: [401] });

		test('is refused and leaves the operator on the form', async ({ page }) => {
			await page.goto(`${SURFACE}/login`);
			await page.locator('#token').fill('not-the-owner-token');
			await page.getByRole('button', { name: 'Sign In' }).click();
			await expect(page).toHaveURL(/\/_cfw\/login/);
			await expect(page.locator('.card.bad')).toBeVisible();
			await page.goto(SURFACE);
			await expect(page).toHaveURL(/\/_cfw\/login/);
		});
	});

	test('the right token opens the recovery page', async ({ page }) => {
		await signInToSurface(page);
		await page.goto(SURFACE);
		for (const name of ['Health', 'Database Update', 'Backups', 'Fix a Stuck Site']) {
			await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
		}
		await expect(page.getByRole('heading', { name: 'Danger Zone' })).toBeVisible();
		await expect(page.getByRole('link', { name: 'Open CMS Admin' })).toHaveAttribute(
			'href',
			'/admin'
		);
	});

	test('signing out closes the page again', async ({ page }) => {
		await signInToSurface(page);
		await page.goto(SURFACE);
		await page.getByRole('link', { name: 'Sign Out' }).click();
		await expect(page).toHaveURL(/\/_cfw\/login/);
		// the cookie is gone rather than merely unused
		await page.goto(SURFACE);
		await expect(page).toHaveURL(/\/_cfw\/login/);
	});

	test('retired addresses redirect to the screen that replaced them', async () => {
		const moved: Record<string, string> = {
			extend: SCREENS.packages,
			git: SCREENS.code,
			deploy: SCREENS.mail,
			access: SCREENS.signin,
			commands: SCREENS.ops,
			operate: SURFACE
		};
		for (const [from, to] of Object.entries(moved)) {
			const res = await fetch(`${BASE_URL}${SURFACE}/${from}`, { redirect: 'manual' });
			expect(res.status, from).toBe(302);
			expect(res.headers.get('location'), from).toBe(to);
		}
	});
});

test.describe('the recovery page buttons', () => {
	test.beforeEach(async ({ page }) => {
		await signInToSurface(page);
		await page.goto(SURFACE);
	});

	const press = async (page: Page, label: string, answer: RegExp) => {
		await page.getByRole('button', { name: label, exact: true }).click();
		await expect(cardOf(page, label).locator('[data-out]'), label).toContainText(answer, {
			timeout: 180_000
		});
	};

	test('the read buttons report what they found', async ({ page }) => {
		await press(page, 'Check Health', /Healthy|Needs a look/);
		await press(page, 'Show Update Log', /update/i);
		await press(page, 'Show Waiting Pages', /waiting/);
	});

	test.describe('a restore range', () => {
		// local workerd keeps no change log and `/pitr` answers 501
		test.use({ refusals: [501] });

		test('is reported, or refused with the platform reason', async ({ page }) => {
			await press(page, 'Check Restore Range', /30 days|keeps no change log/);
		});
	});

	test('the repair buttons report what they did', async ({ page }) => {
		await press(page, 'Update Now', /update|up to date|Nothing ran/i);
		await press(page, 'Clear Cache', /Cache cleared/);
		await press(page, 'Restart Page Builder', /waiting/);
		await press(page, 'Discard Stored Pages', /discarded/);
	});

	test('Update Database runs to an end', async ({ page }) => {
		page.on('dialog', (d) => void d.accept());
		await press(page, 'Update Database', /up to date/);
	});

	test('a danger button does nothing until it is confirmed', async ({ page }) => {
		page.once('dialog', (d) => void d.dismiss());
		await page.getByRole('button', { name: 'Drop Waiting Pages' }).click();
		await expect(cardOf(page, 'Drop Waiting Pages').locator('[data-out]').last()).toBeEmpty();

		page.once('dialog', (d) => void d.accept());
		await press(page, 'Drop Waiting Pages', /Dropped/);
		page.once('dialog', (d) => void d.accept());
		await press(page, 'Reload Starter Data', /starter data/i);
	});

	test('the restore form refuses an unconfirmed or empty restore', async ({ page }) => {
		const submit = page.getByRole('button', { name: 'Restore Database' });
		await submit.click();
		await expect(page.locator('#restore-out')).toContainText('Type the word replace');
		await page.locator('input[name="confirm"]').fill('replace');
		await submit.click();
		await expect(page.locator('#restore-out')).toContainText('Pick a time');
	});

	test('Download Database saves the statements, not a report about them', async ({ page }) => {
		const download = page.waitForEvent('download');
		await page.getByRole('link', { name: 'Download Database' }).click();
		const saved = await download;
		expect(saved.suggestedFilename()).toBe('site.sql');
		expect(readFileSync(await saved.path(), 'utf8')).toContain('CREATE TABLE');
	});
});

test.describe('the screens in the Drupal admin', () => {
	test.beforeEach(async ({ page }) => {
		await signInAsOwner(page);
	});

	test('the panel script is served and each screen draws without overflowing', async ({
		page
	}) => {
		const script = page.waitForResponse((r) => r.url().includes('/js/owner-panel.js'));
		await page.goto(SCREENS.code);
		expect((await script).status()).toBe(200);

		const drawn: [string, string][] = [
			[SCREENS.code, 'Add a Repository'],
			[SCREENS.packages, 'Delivered to This Site'],
			[SCREENS.mail, 'Cloudflare Account'],
			[SCREENS.signin, 'Redirect URI'],
			[SCREENS.ops, 'Available Operations'],
			[SCREENS.status, 'Daily Meters']
		];
		await page.setViewportSize({ width: 390, height: 844 });
		for (const [path, marker] of drawn) {
			await page.goto(path);
			await expect(page.locator('main'), path).toContainText(marker);
			await expect(page.locator('main'), path).not.toContainText('Loading...');
			const overflow = await page.evaluate<number>(
				'document.documentElement.scrollWidth - document.documentElement.clientWidth'
			);
			expect(overflow, `${path} scrolls sideways at 390px`).toBe(0);
		}
		await page.goto(SCREENS.signin);
		await expect(panel(page).locator('.card').first()).not.toHaveCSS('padding-left', '0px');
	});

	test('the meters report what this site has spent', async ({ page }) => {
		await page.goto(SCREENS.status);
		await expect(page.getByRole('row', { name: /Rows written today/ })).toContainText(
			/[\d,]+ of [\d,]+/
		);
	});

	test('Packages answers a real package and offers Enable only after Install', async ({
		page
	}) => {
		await page.goto(SCREENS.packages);
		await panel(page).locator('input[name="q"]').fill('drupal/token');
		await panel(page).getByRole('button', { name: 'Check' }).click();

		const row = panel(page).locator('tbody tr').first();
		await expect(row).toContainText('drupal/token', { timeout: 120_000 });
		await expect(row.locator('td').nth(1)).not.toHaveText('-');
		await expect(row).not.toContainText('not-found');
		await expect(row.getByRole('button', { name: 'Install' })).toBeVisible();
		await expect(row.getByRole('button', { name: 'Enable' })).toBeDisabled();
	});

	test('the Operations Terminal checks a command, then runs it', async ({ page }) => {
		await page.goto(SCREENS.ops);
		await expect(page.getByRole('cell', { name: 'status', exact: true })).toBeVisible();
		await page.getByLabel('Command').fill('status');
		await page.getByRole('button', { name: 'Check' }).click();
		await expect(page.locator('main')).toContainText('Nothing has run yet');
		await panel(page).getByRole('button', { name: 'Run status' }).click();
		await expect(panel(page)).toContainText('status ran.');
	});

	test('the Operations Terminal refuses a command it does not have', async ({ page }) => {
		await page.goto(SCREENS.ops);
		await page.getByLabel('Command').fill('frobnicate');
		await page.getByRole('button', { name: 'Check' }).click();
		await expect(page.locator('main')).toContainText('unknown command "frobnicate"');
		await expect(page.getByRole('button', { name: /^Run / })).toHaveCount(0);
	});

	test.describe('a remote that will not connect', () => {
		// refused on purpose; 4xx is what `/git` answers
		test.use({ refusals: [400, 401, 403, 404] });

		test('is reported rather than failing silently', async ({ page }) => {
			await page.goto(SCREENS.code);
			await panel(page).locator('input[name="repo"]').fill('https://github.com/nope/nope');
			await panel(page).locator('input[name="token"]').fill('not-a-real-token');
			await panel(page).getByRole('button', { name: 'Connect' }).click();
			await expect(panel(page)).toContainText('Could not connect', { timeout: 60_000 });
		});
	});

	test('Sign-In saves an issuer, reports discovery and clears it', async ({ page }) => {
		await page.goto(SCREENS.signin);
		await panel(page).locator('input[name="issuer"]').fill('https://accounts.example.invalid');
		await panel(page).locator('input[name="clientId"]').fill('drupflare-browser-lane');
		await panel(page).getByRole('button', { name: 'Save' }).click();
		// the issuer does not resolve, so the reported failure is what proves the round trip
		await expect(panel(page)).toContainText(/Discovery failed|Refused/, { timeout: 60_000 });

		await page.reload();
		await expect(panel(page)).toContainText('accounts.example.invalid');

		page.once('dialog', (d) => void d.accept());
		await panel(page).getByRole('button', { name: 'Clear' }).click();
		await expect(panel(page).getByRole('heading', { name: 'Not Configured' })).toBeVisible();
	});

	test.describe('mail with no account connected', () => {
		// `/setup/mail` answers 400 until an account is connected
		test.use({ refusals: [400] });

		test('names its own screen as the next step', async ({ page }) => {
			await page.goto(SCREENS.mail);
			await panel(page).getByRole('button', { name: 'Check Mail Setup' }).click();
			await expect(panel(page)).toContainText('on the Mail screen');
		});
	});

	test('Mail refuses an empty client id rather than starting a flow', async ({ page }) => {
		await page.goto(SCREENS.mail);
		await panel(page).getByRole('button', { name: 'Connect With Cloudflare' }).click();
		await expect(panel(page)).toContainText('Enter the client ID');
		expect(new URL(page.url()).pathname).toBe(SCREENS.mail);
	});

	test('Mail hands off to Cloudflare with the callback this origin answers', async ({ page }) => {
		// intercepted, not followed: Cloudflare validates the client id, the Worker does not
		let authorize: URL | null = null;
		await page.route('https://dash.cloudflare.com/**', async (route) => {
			authorize = new URL(route.request().url());
			await route.abort();
		});

		await page.goto(SCREENS.mail);
		await panel(page).locator('input[name="client_id"]').fill('probe-client-id');
		await panel(page).getByRole('button', { name: 'Connect With Cloudflare' }).click();
		await expect.poll(() => authorize !== null).toBe(true);

		const url = authorize as unknown as URL;
		expect(url.pathname).toBe('/oauth2/auth');
		expect(url.searchParams.get('client_id')).toBe('probe-client-id');
		expect(url.searchParams.get('response_type')).toBe('code');
		const redirect = new URL(url.searchParams.get('redirect_uri') ?? '');
		expect(redirect.origin).toBe(new URL(BASE_URL).origin);
		expect(redirect.pathname).toBe('/setup/cf/callback');
	});

	test.describe('a panel without the owner cookie', () => {
		test.use({ refusals: [401] });

		test('offers sign-in and comes back to the same screen', async ({ page }) => {
			await page.context().clearCookies({ name: 'cfw_admin' });
			await page.route('**/git?**', (route) => route.fulfill({ status: 401 }));
			await page.goto(SCREENS.code);
			const link = panel(page).getByRole('link', { name: 'Sign In With Your Owner Token' });
			await expect(link).toHaveAttribute(
				'href',
				`${SURFACE}/login?next=${encodeURIComponent(SCREENS.code)}`
			);
			await page.unroute('**/git?**');
			await link.click();
			await page.locator('#token').fill(ownerToken());
			await page.getByRole('button', { name: 'Sign In' }).click();
			await expect(page).toHaveURL(`${BASE_URL}${SCREENS.code}`);
			await expect(panel(page)).toContainText('Add a Repository');
		});
	});
});

test.describe('the site still works after the screens have been used', () => {
	test('the pages a visitor and an operator need still render', async ({ page }) => {
		await signInAsOwner(page);
		await page.goto(SCREENS.ops);

		for (const path of ['/', '/user/login']) {
			const res = await gotoPage(page, path);
			expect(res.status(), path).toBe(200);
		}
	});

	test('the recovery page is never cached, and Drupal keeps /admin', async () => {
		const surface = await fetch(`${BASE_URL}${SURFACE}`, {
			redirect: 'manual',
			headers: { authorization: `Bearer ${ownerToken()}` }
		});
		expect(surface.headers.get('content-type') ?? '').toContain('text/html');
		expect(surface.headers.get('cache-control')).toContain('no-store');

		const drupal = await fetch(`${BASE_URL}/serve?site=${SITE}&path=%2Fadmin`, {
			redirect: 'manual',
			headers: { cookie: '' }
		});
		expect(drupal.status, '/admin stopped belonging to Drupal').not.toBe(404);
	});
});

/** the owner token is the whole credential, so its handling is asserted rather than assumed */
test.describe('the credential', () => {
	test('is not readable by script once it is a session', async ({ page }) => {
		await signInToSurface(page);
		// an expression string: this tsconfig carries no DOM lib
		const readable = await page.evaluate<string>('document.cookie');
		expect(readable).not.toContain('cfw_admin');
	});

	test('does not travel to a page a visitor can influence', async ({ page }) => {
		await signInToSurface(page);
		const jar = await page.context().cookies(BASE_URL);
		const admin = jar.find((c) => c.name === 'cfw_admin');
		expect(admin, 'no admin cookie was set').toBeDefined();
		expect(admin?.httpOnly).toBe(true);
		expect(admin?.sameSite).toBe('Strict');
	});

	test('a bearer token reaches the same page, so a script needs no browser', async () => {
		const res = await fetch(`${BASE_URL}${SURFACE}`, {
			headers: { authorization: `Bearer ${ownerToken()}` },
			redirect: 'manual'
		});
		expect(res.status).toBe(200);
		expect(await res.text()).toContain('Fix a Stuck Site');
	});
});
