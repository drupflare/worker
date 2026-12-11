/** one line of a hunk body; `noNewline` is set when a `\ No newline` marker follows it */
export type HunkLine = { op: ' ' | '-' | '+'; text: string; noNewline: boolean };

/** one hunk: where its old side starts in the source, and its body */
export type Hunk = { oldStart: number; lines: HunkLine[] };

/** one file a patch changes; a null side is /dev/null (created or deleted); `bare` paths skip the depth strip */
export type FilePatch = {
	oldPath: string | null;
	newPath: string | null;
	bare: boolean;
	hunks: Hunk[];
};

export type ParsedPatch = { ok: true; files: FilePatch[] } | { ok: false; reason: string };

/** where one hunk landed: `offset` lines from its stated start, and the `fuzz` it needed */
export type HunkPlacement = { hunk: number; offset: number; fuzz: number };

export type PatchReport = { path: string; hunks: HunkPlacement[] };

export type PatchResult =
	| { ok: true; files: Map<string, string>; changed: string[]; report: PatchReport[] }
	| { ok: false; reason: string; file?: string; hunk?: number };

/** the most context lines a hunk may lose from each end, as patch(1) defaults to */
export const MAX_FUZZ = 2;

class PatchError extends Error {
	hunk: number | undefined;

	constructor(message: string, hunk?: number) {
		super(message);
		this.hunk = hunk;
	}
}

type Draft = {
	oldPath: string | null;
	newPath: string | null;
	bare: boolean;
	headers: boolean;
	renameFrom?: string;
	renameTo?: string;
	hunks: Hunk[];
};

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function parsePath(raw: string): string | null {
	const name = (raw.split('\t')[0] ?? '').trim();
	if (name === '/dev/null') return null;
	if (name.startsWith('"')) throw new PatchError(`quoted path ${name} is not supported`);
	return name;
}

function parseHunk(lines: readonly string[], at: number, header: RegExpExecArray): [Hunk, number] {
	const oldCount = Number(header[2] ?? 1);
	const newCount = Number(header[4] ?? 1);
	const body: HunkLine[] = [];
	let old = 0;
	let next = 0;
	let i = at;
	while (old < oldCount || next < newCount) {
		const line = lines[i];
		if (line === undefined) throw new PatchError('hunk ends before its line counts are met');
		i++;
		if (line.startsWith('\\')) {
			const last = body[body.length - 1];
			if (last === undefined)
				throw new PatchError('no-newline marker with no line before it');
			last.noNewline = true;
			continue;
		}
		const op = (line === '' ? ' ' : line.charAt(0)) as HunkLine['op'];
		if (op !== ' ' && op !== '-' && op !== '+') {
			throw new PatchError(`hunk line ${i} is not a context, removed or added line`);
		}
		if (op !== '+') old++;
		if (op !== '-') next++;
		if (old > oldCount || next > newCount)
			throw new PatchError('hunk has more lines than its header');
		body.push({ op, text: line === '' ? '' : line.slice(1), noNewline: false });
	}
	while (lines[i]?.startsWith('\\')) {
		body[body.length - 1]!.noNewline = true;
		i++;
	}
	return [{ oldStart: Number(header[1]), lines: body }, i];
}

/** parses a git-style or plain unified diff; a binary or unparseable patch is refused with a reason */
export function parseUnifiedDiff(text: string): ParsedPatch {
	if (text.includes('\0')) return { ok: false, reason: 'binary patch' };
	const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
	if (lines.at(-1) === '') lines.pop();
	const drafts: Draft[] = [];
	let cur: Draft | undefined;
	try {
		let i = 0;
		while (i < lines.length) {
			const line = lines[i] as string;
			i++;
			if (line.startsWith('GIT binary patch') || /^Binary files .* differ$/.test(line)) {
				throw new PatchError('binary patch');
			}
			if (line.startsWith('diff --git ')) {
				cur = { oldPath: null, newPath: null, bare: false, headers: false, hunks: [] };
				drafts.push(cur);
			} else if (line.startsWith('--- ')) {
				if (cur === undefined || cur.headers) {
					cur = { oldPath: null, newPath: null, bare: false, headers: false, hunks: [] };
					drafts.push(cur);
				}
				cur.oldPath = parsePath(line.slice(4));
				const next = lines[i];
				if (next === undefined || !next.startsWith('+++ ')) {
					throw new PatchError('--- line with no +++ line after it');
				}
				cur.newPath = parsePath(next.slice(4));
				cur.headers = true;
				i++;
			} else if (line.startsWith('rename from ')) {
				cur ??= { oldPath: null, newPath: null, bare: true, headers: false, hunks: [] };
				cur.renameFrom = line.slice('rename from '.length);
			} else if (line.startsWith('rename to ')) {
				cur ??= { oldPath: null, newPath: null, bare: true, headers: false, hunks: [] };
				cur.renameTo = line.slice('rename to '.length);
			} else if (HUNK_HEADER.test(line)) {
				if (cur === undefined || !cur.headers) {
					throw new PatchError('hunk before any file header');
				}
				const [hunk, after] = parseHunk(
					lines,
					i,
					HUNK_HEADER.exec(line) as RegExpExecArray
				);
				cur.hunks.push(hunk);
				i = after;
			} else if (line.startsWith('@@')) {
				throw new PatchError(`hunk header ${line} is not a unified diff header`);
			}
		}
	} catch (e) {
		if (e instanceof PatchError) return { ok: false, reason: e.message };
		throw e;
	}
	const files: FilePatch[] = [];
	for (const d of drafts) {
		if (d.headers) {
			files.push({ oldPath: d.oldPath, newPath: d.newPath, bare: false, hunks: d.hunks });
		} else if (d.renameFrom !== undefined && d.renameTo !== undefined) {
			files.push({ oldPath: d.renameFrom, newPath: d.renameTo, bare: true, hunks: d.hunks });
		}
	}
	if (files.length === 0) return { ok: false, reason: 'no file changes found' };
	return { ok: true, files };
}

/** drops `depth` leading components as `patch -p<depth>` does; an a/ or b/ prefix is one component */
export function stripPath(path: string, depth: number): string {
	const parts = path.split('/');
	if (path.startsWith('/') || path.includes('\\') || parts.some((p) => p === '..' || p === '.')) {
		throw new PatchError(`${path} leaves the package`);
	}
	if (parts.length <= depth) throw new PatchError(`${path} has no path under depth ${depth}`);
	const rest = parts.slice(depth);
	if (rest.some((p) => p === '')) throw new PatchError(`${path} has an empty path segment`);
	return rest.join('/');
}

type Text = { lines: string[]; eol: string; finalNewline: boolean };

function splitText(text: string): Text {
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	if (text === '') return { lines: [], eol, finalNewline: true };
	const finalNewline = text.endsWith('\n');
	const body = finalNewline ? text.slice(0, -1) : text;
	return {
		lines: body.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l)),
		eol,
		finalNewline
	};
}

function joinText(file: Text): string {
	if (file.lines.length === 0) return '';
	return file.lines.join(file.eol) + (file.finalNewline ? file.eol : '');
}

function matchesAt(lines: readonly string[], old: readonly string[], at: number): boolean {
	for (let k = 0; k < old.length; k++) if (lines[at + k] !== old[k]) return false;
	return true;
}

/** the nearest position to `expected` where `old` matches, searching outward; -1 when none does */
function search(lines: readonly string[], old: readonly string[], expected: number): number {
	if (old.length === 0) return Math.min(Math.max(expected, 0), lines.length);
	const last = lines.length - old.length;
	const reach = Math.max(Math.abs(expected), Math.abs(last - expected));
	for (let d = 0; d <= reach; d++) {
		for (const at of d === 0 ? [expected] : [expected + d, expected - d]) {
			if (at >= 0 && at <= last && matchesAt(lines, old, at)) return at;
		}
	}
	return -1;
}

/** applies one hunk in place at fuzz 0, 1 or 2; `shift` is the line delta earlier hunks made */
function applyHunk(
	file: Text,
	hunk: Hunk,
	index: number,
	shift: number
): { offset: number; fuzz: number; delta: number } {
	const lead = hunk.lines.findIndex((l) => l.op !== ' ');
	const head = lead < 0 ? hunk.lines.length : lead;
	let tail = 0;
	while (tail < hunk.lines.length && hunk.lines[hunk.lines.length - 1 - tail]!.op === ' ') tail++;
	const oldCount = hunk.lines.filter((l) => l.op !== '+').length;
	for (let fuzz = 0; fuzz <= MAX_FUZZ; fuzz++) {
		const trimHead = Math.min(fuzz, head);
		const trimTail = Math.min(fuzz, tail);
		if (fuzz > 0 && trimHead === 0 && trimTail === 0) break;
		const body = hunk.lines.slice(trimHead, hunk.lines.length - trimTail);
		const oldLines = body.filter((l) => l.op !== '+');
		const old = oldLines.map((l) => l.text);
		const base = oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
		const expected = base + trimHead + shift;
		const at = search(file.lines, old, expected);
		if (at < 0) continue;
		const atEnd = at + old.length === file.lines.length;
		const oldEndsBare = hunk.lines.filter((l) => l.op !== '+').at(-1)?.noNewline === true;
		if (oldEndsBare && (!atEnd || file.finalNewline)) continue;
		const next = body.filter((l) => l.op !== '-');
		file.lines.splice(at, old.length, ...next.map((l) => l.text));
		if (atEnd && next.length > 0) file.finalNewline = next.at(-1)!.noNewline !== true;
		return { offset: at - expected, fuzz, delta: next.length - old.length };
	}
	throw new PatchError(`hunk ${index + 1} does not match the file`, index + 1);
}

/** applies a patch's hunks to one file's text, returning the result and where each hunk landed */
function applyFile(
	text: Text,
	hunks: readonly Hunk[]
): { text: Text; placements: HunkPlacement[] } {
	const file: Text = { ...text, lines: [...text.lines] };
	let shift = 0;
	const placements: HunkPlacement[] = [];
	hunks.forEach((hunk, index) => {
		const got = applyHunk(file, hunk, index, shift);
		shift += got.delta;
		placements.push({ hunk: index + 1, offset: got.offset, fuzz: got.fuzz });
	});
	return { text: file, placements };
}

/**
 * Applies a unified diff to a map of package-relative paths to text. Atomic: every file and hunk
 * applies, or the answer is a refusal and the input map is untouched.
 */
export function applyPatch(
	files: ReadonlyMap<string, string>,
	patchText: string,
	depth: number
): PatchResult {
	const parsed = parseUnifiedDiff(patchText);
	if (!parsed.ok) return { ok: false, reason: parsed.reason };
	const out = new Map(files);
	const changed = new Set<string>();
	const report: PatchReport[] = [];
	let file: string | undefined;
	try {
		for (const fp of parsed.files) {
			const strip = fp.bare ? 0 : depth;
			const oldPath = fp.oldPath === null ? null : stripPath(fp.oldPath, strip);
			const newPath = fp.newPath === null ? null : stripPath(fp.newPath, strip);
			file = newPath ?? oldPath ?? undefined;
			if (oldPath === null && newPath === null)
				throw new PatchError('no file on either side');
			if (oldPath === null && newPath !== null) {
				if (out.has(newPath)) throw new PatchError(`${newPath} already exists`);
				const made = applyFile(splitText(''), fp.hunks);
				out.set(newPath, joinText(made.text));
				changed.add(newPath);
				report.push({ path: newPath, hunks: made.placements });
				continue;
			}
			const source = oldPath === null ? undefined : out.get(oldPath);
			if (oldPath !== null && source === undefined) {
				throw new PatchError(`${oldPath} is not in the package`);
			}
			const done = applyFile(splitText(source as string), fp.hunks);
			if (newPath === null) {
				if (done.text.lines.length > 0)
					throw new PatchError(`${oldPath} is not emptied by the patch`);
				out.delete(oldPath as string);
				changed.add(oldPath as string);
				report.push({ path: oldPath as string, hunks: done.placements });
				continue;
			}
			if (oldPath !== newPath) {
				if (out.has(newPath)) throw new PatchError(`${newPath} already exists`);
				out.delete(oldPath as string);
				changed.add(oldPath as string);
			}
			out.set(newPath, joinText(done.text));
			changed.add(newPath);
			report.push({ path: newPath, hunks: done.placements });
		}
	} catch (e) {
		if (e instanceof PatchError) return { ok: false, reason: e.message, file, hunk: e.hunk };
		throw e;
	}
	return { ok: true, files: out, changed: [...changed].sort(), report };
}
