import { createHmac, timingSafeEqual } from 'node:crypto';
import { DO_SQLITE_MAX_RECORD_BYTES } from '../db/heap-store';
import type { SqlLike } from './tiered-store';

/** Sealed key-value storage that holds the root key and the root bindings. */
export type SealedStore = {
	get(key: string): string | undefined;
	put(key: string, value: string): void;
	delete(key: string): void;
};

const KEY_NAME = 'keel-root-key';

/** Reads the sealed root key, minting one when none exists; a root without its key cannot verify. */
export function epochRootKey(sql: SqlLike, sealed: SealedStore): Uint8Array {
	const existing = sealed.get(KEY_NAME);
	if (existing !== undefined) {
		const key = Uint8Array.from(Buffer.from(existing, 'base64'));
		if (key.byteLength !== 32) throw new Error('invalid sealed paged root key');
		return key;
	}
	const table = sql
		.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cfw_pg_root'")
		.toArray();
	if (table.length && sql.exec('SELECT 1 FROM cfw_pg_root LIMIT 1').toArray().length)
		throw new Error('sealed paged root key missing');
	const key = crypto.getRandomValues(new Uint8Array(32));
	sealed.put(KEY_NAME, Buffer.from(key).toString('base64'));
	return key;
}

/** The authenticated metadata of one paged checkpoint. */
export interface EpochRoot {
	epoch: number;
	logicalBytes: number;
	identity?: Record<string, string>;
	globals: [string, 'number' | 'bigint', string][];
	cursor?: string;
	/** base64 SHA-256 of every logical page, 32 bytes each, in page order */
	hashes: string;
	/** P2: base64 u32 per page, the epoch each page was last written at (follow-up 7) */
	last?: string;
	/** 'space' when `last` holds one slot-state byte per page; absent for an epoch store's root */
	kind?: 'space';
}

const hex = (bytes: Uint8Array) =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Stores and verifies the root of one paged operation, bound to a sealed copy of its MAC. */
export class EpochRootStore {
	constructor(
		private readonly sql: SqlLike,
		private readonly op: string,
		private readonly key: Uint8Array,
		private readonly sealed: SealedStore
	) {
		if (key.byteLength < 32) throw new RangeError('root key must be at least 32 bytes');
		sql.exec(
			'CREATE TABLE IF NOT EXISTS cfw_pg_root (op TEXT PRIMARY KEY, epoch INTEGER NOT NULL, payload TEXT NOT NULL, mac BLOB NOT NULL)'
		);
	}

	/** Reads the root and checks its MAC, its sealed binding and its epoch; undefined when none exists. */
	read(): EpochRoot | undefined {
		const row = this.sql
			.exec('SELECT epoch, payload, mac FROM cfw_pg_root WHERE op = ?', this.op)
			.toArray()[0];
		const binding = this.sealed.get(this.bindingKey());
		if (!row) {
			if (binding !== undefined) throw new Error('paged root missing');
			return undefined;
		}
		const payload = String(row['payload']);
		const stored =
			row['mac'] instanceof ArrayBuffer
				? new Uint8Array(row['mac'])
				: (row['mac'] as Uint8Array);
		const expected = this.mac(payload);
		if (stored.byteLength !== expected.byteLength || !timingSafeEqual(stored, expected))
			throw new Error('paged root MAC mismatch');
		if (binding !== hex(expected)) throw new Error('paged root binding mismatch');
		const root = JSON.parse(payload) as EpochRoot;
		if (root.epoch !== Number(row['epoch'])) throw new Error('paged root epoch mismatch');
		return root;
	}

	/** Writes the root row and its sealed binding; the epoch must be one above the current root. */
	stage(root: EpochRoot) {
		const previous = this.read();
		if (root.epoch !== (previous?.epoch ?? 0) + 1)
			throw new RangeError('root epoch must advance by one');
		const payload = JSON.stringify(root);
		// the root holds a 32-byte hash per page, so a large enough heap cannot be published in one row
		if (payload.length > DO_SQLITE_MAX_RECORD_BYTES - 4096)
			throw new RangeError(
				`paged root is ${payload.length} bytes, over the ${DO_SQLITE_MAX_RECORD_BYTES}-byte record limit; a checkpoint of ${root.logicalBytes / 65_536} pages cannot be published`
			);
		const mac = this.mac(payload);
		this.sql.exec(
			'INSERT OR REPLACE INTO cfw_pg_root (op, epoch, payload, mac) VALUES (?, ?, ?, ?)',
			this.op,
			root.epoch,
			payload,
			mac
		);
		this.sealed.put(this.bindingKey(), hex(mac));
	}

	/** The kind a stored root declares, read without checking its MAC; for choosing how to clean up, never to trust it. */
	kind(): 'space' | undefined {
		const row = this.sql
			.exec('SELECT payload FROM cfw_pg_root WHERE op = ?', this.op)
			.toArray()[0];
		if (!row) return undefined;
		try {
			return (JSON.parse(String(row['payload'])) as EpochRoot).kind;
		} catch {
			return undefined;
		}
	}

	/** Removes this operation's root row and its sealed binding. */
	clear() {
		this.sql.exec('DELETE FROM cfw_pg_root WHERE op = ?', this.op);
		this.sealed.delete(this.bindingKey());
	}

	private bindingKey() {
		return `keel-root:${this.op}`;
	}

	private mac(payload: string) {
		return createHmac('sha256', this.key).update(this.op).update('\0').update(payload).digest();
	}
}
