(function () {
	// the same cap and pace the module screens poll an enable with
	const MAX_POLLS = 100;
	const POLL_MS = 2000;
	const count = (n, one) => n + ' ' + one + (n === 1 ? '' : 's');
	const sleep = () => new Promise((done) => setTimeout(done, POLL_MS));

	function show(out, line, data) {
		const p = document.createElement('p');
		p.textContent = line;
		if (data === undefined) {
			out.replaceChildren(p);
			return;
		}
		const more = document.createElement('details');
		const summary = document.createElement('summary');
		summary.textContent = 'Details';
		const pre = document.createElement('pre');
		pre.textContent = JSON.stringify(data, null, 2).slice(0, 4000);
		more.append(summary, pre);
		out.replaceChildren(p, more);
	}

	async function ask(path, query, method) {
		const res = await fetch(path + (query ? '?' + query : ''), {
			method: method || 'GET',
			credentials: 'same-origin'
		});
		if (res.status === 401) {
			window.location.href =
				'__CFW_LOGIN_PATH__?next=' + encodeURIComponent(location.pathname);
			return null;
		}
		const text = await res.text();
		let data;
		try {
			data = JSON.parse(text);
		} catch (e) {
			data = { ok: false, error: text.slice(0, 300) };
		}
		return { ok: res.ok && data.ok !== false, status: res.status, data };
	}

	const SAY = {
		'/health': (d) => {
			if (d.quarantined) return 'Paused after repeated failures.';
			const level = d.tree && d.tree.level;
			if (!level || level === 'ok' || level === 'info') return 'Healthy.';
			const bad = d.tree.nodes.filter((n) => n.level !== 'ok' && n.level !== 'info');
			return 'Needs a look: ' + bad.map((n) => n.title).join(', ') + '.';
		},
		'/reconcile': (d) => {
			if (d.skipped) return 'Nothing ran: ' + d.skipped + '.';
			const left = (d.steps || []).filter(
				(s) => s.state === 'owed' || s.state === 'failed'
			).length;
			return left
				? count(left, 'update') + ' left. They apply on their own.'
				: 'Everything is up to date.';
		},
		'/invalidate': () => 'Cache cleared.',
		'/bump': () => 'Stored pages discarded. They are rebuilt as people visit.',
		'/armfill': (d) =>
			d.queued
				? 'Building ' + count(d.queued, 'waiting page') + '.'
				: 'No pages are waiting.',
		'/queue': (d) =>
			d.dropped === undefined
				? count(d.depth || 0, 'page') + ' waiting.'
				: 'Dropped ' + count(d.dropped, 'waiting page') + '.',
		'/migrate': (d) => {
			if (d.skipped) return 'The starter data is already loaded.';
			return d.done === false
				? 'Loaded part of the starter data. Press again to continue.'
				: 'Starter data loaded.';
		},
		'/pitr': () => 'You can restore to any minute of the last 30 days.',
		'/updb': (d) => {
			if (d.ran) {
				if (d.ran.ok === false) return d.ran.detail || d.ran.reason;
				return 'The update was undone.';
			}
			return d.run ? 'Last update: ' + d.run.phase + '.' : 'No database update has run.';
		}
	};

	// starting a run changes nothing further on its own, so the page drives it beat by beat
	async function updateDatabase(out) {
		let reply = await ask('/updb', 'action=prepare', 'POST');
		if (!reply) return;
		const started = reply.data.ran;
		if (started && started.ok === false && started.reason !== 'run-already-live') {
			show(out, started.detail || started.reason, reply.data);
			return;
		}
		for (let poll = 0; poll < MAX_POLLS; poll++) {
			const data = reply.data;
			const run = data.status && data.status.run;
			const busy = data.busy || reply.status === 503;
			if (run && run.phase === 'complete') {
				show(out, 'The database is up to date.', data);
				return;
			}
			if (run && run.phase === 'halted') {
				show(out, 'The update stopped. Undo it in Danger Zone.', data);
				return;
			}
			if (!busy && (!reply.ok || (data.updb && data.updb.ok === false))) {
				const why = data.error || (data.updb && (data.updb.error || data.updb.reason));
				show(out, 'Failed: ' + (why || 'HTTP ' + reply.status), data);
				return;
			}
			show(out, busy ? 'The site is busy, waiting...' : 'Updating the database...');
			await sleep();
			reply = await ask('/updb', 'action=run', 'POST');
			if (!reply) return;
		}
		show(out, 'Still running. Press Update Database again to keep going.');
	}

	async function act(b, out) {
		if (b.dataset.path === '/updb' && b.dataset.query === 'action=prepare') {
			await updateDatabase(out);
			return;
		}
		const reply = await ask(b.dataset.path, b.dataset.query, b.dataset.method);
		if (!reply) return;
		const d = reply.data;
		if (!reply.ok) {
			show(out, 'Failed: ' + (d.error || d.reason || 'HTTP ' + reply.status), d);
			return;
		}
		const say = SAY[b.dataset.path];
		show(out, say ? say(d) : 'Done.', d);
	}

	document.querySelectorAll('button[data-path]').forEach((b) => {
		b.addEventListener('click', async () => {
			if (b.dataset.confirm && !window.confirm(b.dataset.confirm)) return;
			const out = b.closest('[data-card]').querySelector('[data-out]');
			b.disabled = true;
			show(out, 'Working...');
			try {
				await act(b, out);
			} catch (err) {
				show(out, 'Failed: ' + err.message);
			}
			b.disabled = false;
		});
	});

	const restore = document.getElementById('restore-form');
	if (restore) {
		restore.addEventListener('submit', async (e) => {
			e.preventDefault();
			const o = document.getElementById('restore-out');
			const form = new FormData(e.target);
			if (form.get('confirm') !== 'replace') {
				o.textContent = 'Type the word replace to confirm.';
				return;
			}
			const at = String(form.get('at') || '');
			let bookmark = String(form.get('bookmark') || '').trim();
			if (!bookmark && !at) {
				o.textContent = 'Pick a time to restore to.';
				return;
			}
			o.textContent = 'Scheduling...';
			try {
				if (!bookmark) {
					const found = await ask(
						'/pitr',
						'at=' + encodeURIComponent(new Date(at).toISOString())
					);
					if (!found) return;
					if (!found.ok) throw new Error(found.data.error || 'refused');
					bookmark = found.data.bookmark;
				}
				const reply = await ask(
					'/pitr',
					'bookmark=' + encodeURIComponent(bookmark),
					'POST'
				);
				if (!reply) return;
				if (!reply.ok) throw new Error(reply.data.error || 'refused');
				// the undo exists ONLY in this reply; there is no second call that can produce it
				o.textContent =
					'Scheduled. It applies when the site next restarts. Keep this restore code, it is the only way back: ' +
					(reply.data.undo || 'none reported');
			} catch (err) {
				o.textContent = 'Failed: ' + err.message;
			}
		});
	}
})();
