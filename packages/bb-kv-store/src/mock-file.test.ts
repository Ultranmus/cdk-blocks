// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The data file of the mock (`mock-file.ts`): the current format, a corrupt
 * entry, the two earlier formats that the loader converts, and a file that the
 * loader cannot read. "A corrupt entry" and "an earlier format" are separate
 * cases, with separate tests. Then the writes: what each one costs, what a
 * process that dies in the middle of one leaves, and two stores over one file.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { beforeEach, describe, mock, test } from 'node:test';
import type { ChildLogger } from '@aws-cdk-blocks/bb-logger';
import { z } from 'zod';
import { KVStore } from './index.mock.js';

beforeEach(() => {
	try {
		rmSync('.cdk-blocks/local/data', { recursive: true, force: true });
		rmSync('.bb-data', { recursive: true, force: true });
	} catch {}
});

let n = 0;
const testScope = () => ({ id: `kv-file-${++n}-${Date.now()}` }) as any;

/** A logger that keeps what the store reports at warn level. */
function recorder(): { warnings: string[]; logger: ChildLogger } {
	const warnings: string[] = [];
	const logger: ChildLogger = {
		debug() {},
		info() {},
		error() {},
		warn(message) {
			warnings.push(message);
		},
		child: () => logger,
	};
	return { warnings, logger };
}

/**
 * The mock data directory of the store `id` under `scope`, created if it does
 * not exist. The path comes from the ids, not from a store: a store with other
 * options over the same directory would read the file as its own.
 */
function dataDir(scope: { id: string }, id: string): string {
	const dir = join('.cdk-blocks/local/data', `${scope.id}-${id}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

const readJson = (dir: string, name = 'store.json') => JSON.parse(readFileSync(join(dir, name), 'utf8'));
const nowSeconds = () => Math.floor(Date.now() / 1000);

const orderOptions = {
	schema: z.object({ userId: z.string(), orderId: z.string(), total: z.number() }),
	key: { partitionKey: 'userId', sortKey: 'orderId' },
} as const;

// ── The current format ──────────────────────────────────────────────────────

describe('the current format', () => {
	test('a write gives { version: 2, items } with the exact DynamoDB items', async () => {
		const scope = testScope();
		const store = new KVStore(scope, 'kv');
		await store.put('a', 'hello', { expiresAt: 1_800_000_000 });
		await store.put('b', 'world');
		assert.deepEqual(readJson(dataDir(scope, 'kv')), {
			version: 2,
			items: [
				{ _bkv_pk: 'a', _bkv_value: 'hello', _bkv_ttl: 1_800_000_000 },
				{ _bkv_pk: 'b', _bkv_value: 'world' },
			],
		});
	});

	test('a store loads the file that it wrote, with no warning and no other file', async () => {
		const scope = testScope();
		await new KVStore(scope, 'orders', orderOptions).put({ userId: 'alice', orderId: '001' }, { total: 12 });
		const { warnings, logger } = recorder();
		const reloaded = new KVStore(scope, 'orders', { ...orderOptions, logger });
		assert.deepEqual(await reloaded.get({ userId: 'alice', orderId: '001' }), {
			userId: 'alice',
			orderId: '001',
			total: 12,
		});
		assert.deepEqual(warnings, []);
		assert.equal(join('.cdk-blocks/local/data', reloaded.fullId), dataDir(scope, 'orders'));
		assert.deepEqual(readdirSync(dataDir(scope, 'orders')), ['store.json']);
	});
});

// ── A corrupt entry ─────────────────────────────────────────────────────────

describe('a corrupt entry in a file of the current format', () => {
	test('is left out; the other items load; the store reports it once and keeps a copy of the file', async () => {
		const scope = testScope();
		await new KVStore(scope, 'kv').put('a', 'x');
		const dir = dataDir(scope, 'kv');
		const file = readJson(dir);
		file.items.push('not an item', { noKey: true }, null);
		// An item with a field name that a write refuses is not an item either.
		const damaged = JSON.stringify(file).replace(/\]\}$/, ',{"_bkv_pk":"p","__proto__":{"admin":true}}]}');
		writeFileSync(join(dir, 'store.json'), damaged);

		const { warnings, logger } = recorder();
		const reloaded = new KVStore(scope, 'kv', { logger });
		assert.deepEqual(await Array.fromAsync(reloaded.scan()), [{ key: 'a', value: 'x' }]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /4 of the entries .* are not items of this store/);
		assert.ok(warnings[0].includes(join(dir, 'store.json.bak')));
		assert.equal(readFileSync(join(dir, 'store.json.bak'), 'utf8'), damaged);

		// The store wrote the file again without the entries, so the next load is clean.
		assert.deepEqual(readJson(dir), { version: 2, items: [{ _bkv_pk: 'a', _bkv_value: 'x' }] });
		const second = recorder();
		new KVStore(scope, 'kv', { logger: second.logger });
		assert.deepEqual(second.warnings, []);
		assert.deepEqual(readdirSync(dir).sort(), ['store.json', 'store.json.bak']);
	});
});

// ── An earlier format ───────────────────────────────────────────────────────

describe('a file of an earlier format is converted', () => {
	test('version 1 of KVStore: a JSON string for each key, or { value, ttl }', async () => {
		const scope = testScope();
		const dir = dataDir(scope, 'kv');
		const future = nowSeconds() + 3600;
		writeFileSync(
			join(dir, 'store.json'),
			JSON.stringify({
				greeting: JSON.stringify('hello'),
				user: JSON.stringify({ name: 'Ada', tags: ['a'] }),
				count: JSON.stringify(3),
				session: { value: JSON.stringify('live'), ttl: future },
				old: { value: JSON.stringify('dead'), ttl: 1 },
			}),
		);

		const { warnings, logger } = recorder();
		const store = new KVStore<unknown>(scope, 'kv', { logger });
		assert.equal(await store.get('greeting'), 'hello');
		assert.deepEqual(await store.get('user'), { name: 'Ada', tags: ['a'] });
		assert.equal(await store.get('count'), 3);
		assert.equal(await store.get('session'), 'live');
		// An entry whose expiry has passed is not carried over.
		assert.equal(await store.get('old'), null);
		const entries = await Array.fromAsync(store.scan());
		assert.equal(entries.find((entry) => entry.key === 'session')?.expiresAt, future);
		assert.deepEqual(warnings, []);

		// The file is in the current format now. The file of the release is kept as a copy.
		assert.deepEqual(readJson(dir), {
			version: 2,
			items: [
				{ _bkv_pk: 'greeting', _bkv_value: 'hello' },
				{ _bkv_pk: 'user', name: 'Ada', tags: ['a'] },
				{ _bkv_pk: 'count', _bkv_value: 3 },
				{ _bkv_pk: 'session', _bkv_value: 'live', _bkv_ttl: future },
			],
		});
		assert.deepEqual(readdirSync(dir).sort(), ['store.json', 'store.json.bak']);
		assert.equal(readJson(dir, 'store.json.bak').greeting, JSON.stringify('hello'));
	});

	test('the data.json of DistributedTable, when the directory has no store.json', async () => {
		const scope = testScope();
		const dir = dataDir(scope, 'orders');
		const rows = [
			{ userId: 'alice', orderId: '001', total: 12 },
			{ userId: 'alice', orderId: '002', total: 7 },
		];
		const tableFile = JSON.stringify(rows.map((row) => [JSON.stringify([row.userId, row.orderId]), row]));
		writeFileSync(join(dir, 'data.json'), tableFile);

		const { warnings, logger } = recorder();
		const store = new KVStore(scope, 'orders', { ...orderOptions, logger });
		assert.deepEqual(await store.get({ userId: 'alice', orderId: '002' }), rows[1]);
		const hits = await Array.fromAsync(store.query({ where: { userId: { equals: 'alice' } } }));
		assert.deepEqual(
			hits.map((hit) => hit.value),
			rows,
		);
		assert.deepEqual(warnings, []);

		// store.json is the file of the store from now on; the table file stays as it was.
		assert.deepEqual(readJson(dir), { version: 2, items: rows });
		assert.equal(readFileSync(join(dir, 'data.json'), 'utf8'), tableFile);
		assert.deepEqual(readdirSync(dir).sort(), ['data.json', 'store.json']);
	});

	test('a data.json is not read when the directory has a store.json', async () => {
		const scope = testScope();
		await new KVStore(scope, 'orders', orderOptions).put({ userId: 'bob', orderId: '900' }, { total: 1 });
		const dir = dataDir(scope, 'orders');
		const stale = { userId: 'alice', orderId: '001', total: 12 };
		writeFileSync(join(dir, 'data.json'), JSON.stringify([[JSON.stringify(['alice', '001']), stale]]));
		const reloaded = new KVStore(scope, 'orders', orderOptions);
		assert.equal(await reloaded.get({ userId: 'alice', orderId: '001' }), null);
		assert.equal((await Array.fromAsync(reloaded.scan())).length, 1);
	});
});

// ── A file that the store cannot read ───────────────────────────────────────

describe('a file that the store cannot read is set aside and never written over', () => {
	const cases: Array<[name: string, fileName: string, content: string]> = [
		['text that is not JSON', 'store.json', 'not json {'],
		['a JSON array in store.json', 'store.json', '[1, 2]'],
		['a later version', 'store.json', JSON.stringify({ version: 3, items: [] })],
		[
			'a version 1 file with an entry that is not a version 1 entry',
			'store.json',
			JSON.stringify({ a: JSON.stringify('x'), b: { _bkv_pk: 'b', _bkv_value: 'y' } }),
		],
		['a version 1 entry whose value is not JSON text', 'store.json', JSON.stringify({ a: 'plain text' })],
		[
			'a version 1 entry that the layout of a write refuses',
			'store.json',
			JSON.stringify({ a: JSON.stringify({ _bkv_pk: 'other' }) }),
		],
		[
			'a data.json for a store with a string key',
			'data.json',
			JSON.stringify([[JSON.stringify(['a']), { id: 'a' }]]),
		],
	];
	for (const [name, fileName, content] of cases) {
		test(name, async () => {
			const scope = testScope();
			const dir = dataDir(scope, 'kv');
			writeFileSync(join(dir, fileName), content);

			const { warnings, logger } = recorder();
			const store = new KVStore(scope, 'kv', { logger });
			assert.deepEqual(await Array.fromAsync(store.scan()), []);
			assert.equal(warnings.length, 1);
			assert.match(warnings[0], /is not in a format that this version can read/);
			assert.ok(warnings[0].includes(join(dir, `${fileName}.bak`)));
			assert.equal(existsSync(join(dir, fileName)), false);
			assert.equal(readFileSync(join(dir, `${fileName}.bak`), 'utf8'), content);

			// A write makes a new file. The file that was set aside keeps its content.
			await store.put('a', 'new');
			assert.deepEqual(readJson(dir), { version: 2, items: [{ _bkv_pk: 'a', _bkv_value: 'new' }] });
			assert.equal(readFileSync(join(dir, `${fileName}.bak`), 'utf8'), content);
		});
	}

	test('a version 1 file for a store that now declares a key', async () => {
		const scope = testScope();
		const dir = dataDir(scope, 'orders');
		const content = JSON.stringify({ 'alice:001': JSON.stringify({ total: 12 }) });
		writeFileSync(join(dir, 'store.json'), content);
		const { warnings, logger } = recorder();
		const store = new KVStore(scope, 'orders', { ...orderOptions, logger });
		assert.deepEqual(await Array.fromAsync(store.scan()), []);
		assert.equal(warnings.length, 1);
		assert.equal(readFileSync(join(dir, 'store.json.bak'), 'utf8'), content);
	});

	test('a second file that cannot be read gets a second name', async () => {
		const scope = testScope();
		const dir = dataDir(scope, 'kv');
		for (const content of ['first {', 'second {']) {
			writeFileSync(join(dir, 'store.json'), content);
			new KVStore(scope, 'kv', { logger: recorder().logger });
		}
		assert.equal(readFileSync(join(dir, 'store.json.bak'), 'utf8'), 'first {');
		assert.equal(readFileSync(join(dir, 'store.json.bak.2'), 'utf8'), 'second {');
		assert.deepEqual(readdirSync(dir).sort(), ['store.json.bak', 'store.json.bak.2']);
	});
});

// ── Writes ──────────────────────────────────────────────────────────────────

/** The bytes that `run` gives to the file system. */
async function bytesWritten(run: () => Promise<unknown>): Promise<number> {
	const { writeFileSync: writeFile, writeSync: write } = fs;
	let bytes = 0;
	const counters = [
		mock.method(fs, 'writeFileSync', (...args: Parameters<typeof writeFile>) => {
			bytes += typeof args[1] === 'string' ? Buffer.byteLength(args[1]) : args[1].byteLength;
			writeFile(...args);
		}),
		mock.method(fs, 'writeSync', (...args: Parameters<typeof write>) => {
			const written = write(...args);
			bytes += written;
			return written;
		}),
	];
	syncBuiltinESMExports();
	try {
		await run();
	} finally {
		for (const counter of counters) counter.mock.restore();
		syncBuiltinESMExports();
	}
	return bytes;
}

const itemsOf = (dir: string): Record<string, unknown>[] => readJson(dir).items;
const values = async (store: KVStore<unknown>) =>
	Object.fromEntries((await Array.fromAsync(store.scan())).map(({ key, value }) => [key, value]));

describe('a write changes the file in place', () => {
	test('the bytes of a write do not depend on the number of items in the store', async () => {
		const costs: number[][] = [];
		for (const size of [100, 3000]) {
			const store = new KVStore<{ n: number }>(testScope(), 'kv');
			await store.putBatch(Array.from({ length: size }, (_, i) => ({ key: `key-${1000 + i}`, value: { n: 1 } })));
			costs.push([
				await bytesWritten(() => store.put('new-1', { n: 1 })),
				await bytesWritten(() => store.put('key-1050', { n: 2 })),
				await bytesWritten(() => store.increment('key-1051', 'n')),
				await bytesWritten(() => store.delete('key-1000')),
				await bytesWritten(() => store.deleteBatch(['key-1001', 'key-1052'])),
			]);
		}
		assert.deepEqual(costs[1], costs[0]);
		for (const bytes of costs[0]) assert.ok(bytes > 0 && bytes < 300, `${bytes} bytes`);
	});

	test('many updates of few items do not grow the file without end, and cost a few times their own size', async () => {
		const scope = testScope();
		const store = new KVStore<{ n: number }>(scope, 'kv');
		await store.putBatch(Array.from({ length: 50 }, (_, i) => ({ key: `key-${10 + i}`, value: { n: 0 } })));
		const path = join(dataDir(scope, 'kv'), 'store.json');
		const before = statSync(path).size;
		let largest = 0;
		const bytes = await bytesWritten(async () => {
			for (let i = 0; i < 1000; i++) {
				await store.increment(`key-${10 + (i % 50)}`, 'n');
				largest = Math.max(largest, statSync(path).size);
			}
		});
		assert.ok(largest < before * 2.5, `${largest} bytes, from ${before}`);
		assert.ok(bytes < 1000 * (before / 50) * 5, `${bytes} bytes`);
	});

	test('the text of a new item is the text that a write of the whole file gives', async () => {
		const scope = testScope();
		const store = new KVStore<unknown>(scope, 'kv');
		for (let i = 0; i < 20; i++) await store.put(`k${i}`, { text: 'é "\n    }', list: [i, { deep: [] }] });
		const text = readFileSync(join(dataDir(scope, 'kv'), 'store.json'), 'utf8');
		assert.equal(text, JSON.stringify(JSON.parse(text), null, 2));
	});

	test('after any sequence of writes the file is JSON with each item once, and loads as the store', async () => {
		const scope = testScope();
		const dir = dataDir(scope, 'kv');
		let store = new KVStore<unknown>(scope, 'kv');
		const model = new Map<string, unknown>();
		let seed = 7;
		const random = (max: number) => {
			seed = (seed * 48271) % 2147483647;
			return seed % max;
		};
		const value = () =>
			[`text ${'é'.repeat(random(30))}`, random(1000), { a: 'x'.repeat(random(200)), b: [1, { c: null }] }][
				random(3)
			];
		for (let step = 0; step < 1500; step++) {
			const keys = [...new Set(Array.from({ length: 1 + random(4) }, () => `k${random(40)}`))];
			// Long runs of deletes empty the store, and long runs of puts fill it again.
			if (random(10) < (step % 300 < 150 ? 7 : 2)) {
				const entries = keys.map((key) => ({ key, value: value() }));
				for (const entry of entries) model.set(entry.key, entry.value);
				await store.putBatch(entries);
			} else {
				for (const key of keys) model.delete(key);
				await store.deleteBatch(keys);
			}
			assert.deepEqual(
				itemsOf(dir)
					.map((item) => item._bkv_pk)
					.sort(),
				[...model.keys()].sort(),
				`step ${step}`,
			);
			if (step % 25 === 0) {
				store = new KVStore<unknown>(scope, 'kv');
				assert.deepEqual(await values(store), Object.fromEntries(model), `step ${step}`);
			}
		}
	});

	test('a file that was deleted comes back whole with the next write, and the file mode stays', async () => {
		const scope = testScope();
		const path = join(dataDir(scope, 'kv'), 'store.json');
		const store = new KVStore(scope, 'kv');
		for (const key of ['a', 'b', 'c', 'd', 'e', 'f']) await store.put(key, key);
		rmSync(path);
		await store.put('g', 'g');
		assert.equal(itemsOf(dataDir(scope, 'kv')).length, 7);
		chmodSync(path, 0o600);
		await new KVStore(scope, 'kv').put('h', 'h');
		assert.equal(statSync(path).mode & 0o777, 0o600);
	});
});

describe('two stores over one file, as in two processes', () => {
	test('each write leaves the file with the items of the store that wrote it', async () => {
		const scope = testScope();
		const dir = dataDir(scope, 'kv');
		const seed = Array.from({ length: 10 }, (_, i) => ({ key: `s${i}`, value: 'seed' }));
		await new KVStore(scope, 'kv').putBatch(seed);
		const one = new KVStore<unknown>(scope, 'kv');
		const two = new KVStore<unknown>(scope, 'kv');
		for (let i = 0; i < 20; i++) {
			const [name, store] = i % 3 === 0 ? (['one', one] as const) : (['two', two] as const);
			await store.put(`${name}-${i}`, name);
			await store.put('s1', `${name} ${i}`);
			const entries = Object.fromEntries(itemsOf(dir).map((item) => [item._bkv_pk, item._bkv_value]));
			assert.deepEqual(entries, await values(store));
		}
		assert.deepEqual(readdirSync(dir), ['store.json']);
	});
});

describe('another process writes while a write is in progress', () => {
	/** Run `other` right after call number `after` of `fs[name]` in `run`. */
	async function during(
		name: 'fstatSync' | 'writeSync',
		after: number,
		other: () => void,
		run: () => Promise<unknown>,
	) {
		const original = fs[name];
		let calls = 0;
		const hook = mock.method(fs, name, (...args: unknown[]) => {
			const result: unknown = Reflect.apply(original, fs, args);
			if (++calls === after) other();
			return result;
		});
		syncBuiltinESMExports();
		try {
			await run();
		} finally {
			hook.mock.restore();
			syncBuiltinESMExports();
		}
		assert.ok(calls >= after, 'the other process ran');
	}

	for (const [when, name, call] of [
		['after the check of the file', 'fstatSync', 1],
		['between the new entry and the removal of the old one', 'writeSync', 1],
		['before the comma of the new entry', 'writeSync', 2],
	] as const) {
		test(`a file replaced ${when}: the write is in the new file, whole`, async () => {
			const scope = testScope();
			const dir = dataDir(scope, 'kv');
			const path = join(dir, 'store.json');
			const store = new KVStore<unknown>(scope, 'kv');
			await store.putBatch(Array.from({ length: 20 }, (_, i) => ({ key: `k${i}`, value: i })));
			// As the local dashboard does it: a temporary file, and a rename.
			const items = itemsOf(dir).map((item) => ({ ...item, _bkv_value: 'edited, and longer than it was' }));
			const replace = () => {
				writeFileSync(`${path}.tmp`, JSON.stringify({ version: 2, items }, null, 2));
				fs.renameSync(`${path}.tmp`, path);
			};
			await during(name, call, replace, () => store.put('k3', 'written'));
			const entries = itemsOf(dir).map((item) => [item._bkv_pk, item._bkv_value]);
			assert.equal(entries.length, 20);
			assert.deepEqual(Object.fromEntries(entries), await values(store));
			assert.equal(await new KVStore<unknown>(scope, 'kv').get('k3'), 'written');
			await store.put('k4', 'next');
			assert.deepEqual(await values(new KVStore<unknown>(scope, 'kv')), await values(store));
		});
	}
});

describe('another process changed the file, and its inode, size and time are as before', () => {
	// `b` and `d` have the same length, so one fits in the place of the other.
	const own = [...'abcdefghijkl'].map((key, i) => ({
		_bkv_pk: key,
		_bkv_value: 'x'.repeat(key === 'b' ? 16 : 1 + 5 * i),
	}));
	const text = (items: unknown[], indent?: number) => JSON.stringify({ version: 2, items }, null, indent);
	/** The entry of `d` in the file, with the comma before it. */
	const d = `,${text([own[3]], 2).slice(text([], 2).indexOf('[') + 1, -'\n  ]\n}'.length)}`;
	const cases: Array<
		[name: string, change: (file: string) => string, write: (store: KVStore<unknown>) => Promise<unknown>]
	> = [
		[
			'the entry to remove is in another place',
			(file) => {
				const end = '\n  ]\n}';
				const reversed = text(JSON.parse(file).items.reverse(), 2).slice(0, -end.length);
				return reversed.padEnd(file.length - end.length) + end;
			},
			(store) => store.put('e', 'new'),
		],
		[
			'an entry is in the spaces after the first one',
			(file) => file.replace(d, ' '.repeat(d.length)).replace(' '.repeat(d.length), d),
			(store) => store.delete('a'),
		],
		[
			'the end has another form',
			(file) => text(JSON.parse(file).items).padEnd(file.length),
			(store) => store.put('new', 'n'),
		],
	];
	for (const [name, change, write] of cases) {
		test(name, async () => {
			const scope = testScope();
			const dir = dataDir(scope, 'kv');
			const path = join(dir, 'store.json');
			const store = new KVStore<unknown>(scope, 'kv');
			await store.putBatch(own.map((item) => ({ key: item._bkv_pk, value: item._bkv_value })));
			await store.delete('b');
			const stats = statSync(path, { bigint: true });
			const file = readFileSync(path, 'utf8');
			const other = change(file);
			assert.notEqual(other, file);
			assert.equal(other.length, file.length);
			assert.equal(JSON.parse(other).items.length, own.length - 1);
			writeFileSync(path, other);
			const hook = mock.method(fs, 'fstatSync', () => stats);
			syncBuiltinESMExports();
			try {
				await write(store);
			} finally {
				hook.mock.restore();
				syncBuiltinESMExports();
			}
			const entries = itemsOf(dir).map((item) => [item._bkv_pk, item._bkv_value]);
			assert.deepEqual(Object.fromEntries(entries), await values(store));
			assert.equal(entries.length, (await Array.fromAsync(store.scan())).length);
			assert.deepEqual(readdirSync(dir), ['store.json']);
		});
	}
});

describe('on Windows, another program has the file open', () => {
	/** Run `run` as on `platform`, with a rename that fails `failures` times. Returns the number of renames. */
	async function withBusyFile(
		platform: NodeJS.Platform,
		failures: number,
		run: () => Promise<unknown>,
	): Promise<number> {
		const actual = process.platform;
		const rename = fs.renameSync;
		let calls = 0;
		const hook = mock.method(fs, 'renameSync', (from: string, to: string) => {
			if (++calls <= failures) {
				const code = calls % 2 === 1 ? 'EPERM' : 'EBUSY';
				throw Object.assign(new Error(`${code}: rename`), { code });
			}
			rename(from, to);
		});
		syncBuiltinESMExports();
		Object.defineProperty(process, 'platform', { value: platform });
		try {
			await run();
		} finally {
			Object.defineProperty(process, 'platform', { value: actual });
			hook.mock.restore();
			syncBuiltinESMExports();
		}
		return calls;
	}

	for (const [name, failures, renames] of [
		['for a moment: the rename is tried again', 2, 3],
		['all the time: the file is written without a rename', Number.POSITIVE_INFINITY, 5],
	] as const) {
		test(name, async () => {
			const scope = testScope();
			const store = new KVStore<unknown>(scope, 'kv');
			const entries = Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, value: i }));
			assert.equal(await withBusyFile('win32', failures, () => store.putBatch(entries)), renames);
			// The write that follows finds the file as the one before left it.
			await store.put('k3', 'next');
			assert.deepEqual(await values(new KVStore<unknown>(scope, 'kv')), await values(store));
			assert.equal(itemsOf(dataDir(scope, 'kv')).length, 10);
			assert.deepEqual(readdirSync(dataDir(scope, 'kv')), ['store.json']);
		});
	}

	test('on another system the same error is an error of the write, and the next write has the item', async () => {
		const scope = testScope();
		const store = new KVStore<unknown>(scope, 'kv');
		const renames = await withBusyFile('linux', 1, () => assert.rejects(store.put('a', 1), /EPERM/));
		assert.equal(renames, 1);
		assert.deepEqual(readdirSync(dataDir(scope, 'kv')), []);
		await store.put('b', 2);
		assert.deepEqual(await values(new KVStore<unknown>(scope, 'kv')), { a: 1, b: 2 });
	});
});

describe('a process that dies in the middle of a write', () => {
	/** Run `run`, and return every write to a file that it makes at a position. */
	async function positionedWrites(run: () => Promise<unknown>): Promise<{ bytes: Buffer; position: number }[]> {
		const write = fs.writeSync;
		const writes: { bytes: Buffer; position: number }[] = [];
		const hook = mock.method(
			fs,
			'writeSync',
			(fd: number, bytes: Buffer, offset: number, length: number, position: number) => {
				writes.push({ bytes: Buffer.from(bytes.subarray(offset, offset + length)), position });
				return write(fd, bytes, offset, length, position);
			},
		);
		syncBuiltinESMExports();
		try {
			await run();
		} finally {
			hook.mock.restore();
			syncBuiltinESMExports();
		}
		return writes;
	}

	/** `file` after each byte of `writes`. */
	function* statesOf(file: Buffer, writes: { bytes: Buffer; position: number }[]): Generator<Buffer> {
		let state: Buffer = file;
		for (const { bytes, position } of writes) {
			for (const [i, byte] of bytes.entries()) {
				const at = position + i;
				state = Buffer.concat([state], Math.max(state.length, at + 1));
				state[at] = byte;
				yield state;
			}
		}
	}

	/** The items if the text is JSON. A reader that is not the loader sees these. */
	function itemsIfJson(file: Buffer): Record<string, unknown>[] | undefined {
		try {
			return JSON.parse(file.toString()).items;
		} catch {
			return undefined;
		}
	}

	const start = Object.fromEntries([...'abcdefghijkl'].map((key) => [key, { v: key }]));
	const changed = { v: 'é', deep: { list: [1, { x: 2 }] } };
	const cases: Array<[name: string, run: (store: KVStore<unknown>) => Promise<unknown>]> = [
		['a new item', (store) => store.put('new', changed)],
		['an update of the first item', (store) => store.put('a', changed)],
		['an update of an item in the middle', (store) => store.put('d', changed)],
		['an update of the last item', (store) => store.put('l', changed)],
		['a delete of the first item', (store) => store.delete('a')],
		['a delete of an item in the middle', (store) => store.delete('d')],
		[
			'a batch with an update and a new item',
			(store) =>
				store.putBatch([
					{ key: 'new', value: { v: 1 } },
					{ key: 'a', value: { v: 2 } },
				]),
		],
	];
	for (const [name, run] of cases) {
		test(`${name}: after every byte, each item is as before or as after, and no reader finds two of a key`, async () => {
			const scope = testScope();
			const dir = dataDir(scope, 'kv');
			const path = join(dir, 'store.json');
			const store = new KVStore<unknown>(scope, 'kv');
			await store.putBatch(Object.entries(start).map(([key, value]) => ({ key, value })));
			const before = readFileSync(path);
			const writes = await positionedWrites(() => run(store));
			const after = await values(store);
			let last: Buffer = before;
			for (const file of statesOf(before, writes)) {
				last = file;
				const keys = itemsIfJson(file)?.map((item) => item._bkv_pk);
				if (keys) assert.equal(new Set(keys).size, keys.length, file.toString());
				rmSync(dir, { recursive: true });
				mkdirSync(dir);
				writeFileSync(path, file);
				const loaded = new KVStore<unknown>(scope, 'kv', { logger: recorder().logger });
				const state = await values(loaded);
				for (const key of new Set([...Object.keys(start), ...Object.keys(after), ...Object.keys(state)])) {
					const value = JSON.stringify(state[key]);
					assert.ok(
						value === JSON.stringify(start[key]) || value === JSON.stringify(after[key]),
						`${key}: ${value} in ${file}`,
					);
				}
				// The next write works, and the next load has nothing to report.
				await loaded.put('next', 'x');
				const { warnings, logger } = recorder();
				assert.deepEqual(await values(new KVStore<unknown>(scope, 'kv', { logger })), { ...state, next: 'x' });
				assert.deepEqual(warnings, []);
			}
			assert.deepEqual(new Set(itemsIfJson(last)?.map((item) => item._bkv_pk)), new Set(Object.keys(after)));
		});
	}

	test('a file that is not whole is reported once, with a copy', async () => {
		const scope = testScope();
		const dir = dataDir(scope, 'kv');
		await new KVStore(scope, 'kv').putBatch([
			{ key: 'a', value: 'x' },
			{ key: 'b', value: 'y' },
		]);
		const cut = readFileSync(join(dir, 'store.json'), 'utf8').slice(0, -20);
		writeFileSync(join(dir, 'store.json'), cut);
		const { warnings, logger } = recorder();
		assert.deepEqual(await values(new KVStore<unknown>(scope, 'kv', { logger })), { a: 'x' });
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /is not whole.* The store has the 1 entries that are complete/);
		assert.equal(readFileSync(join(dir, 'store.json.bak'), 'utf8'), cut);
	});

	/**
	 * Fill a store of `size` items of `bytes` bytes in another process, then run
	 * `write` there. SIGKILL ends that process in write call number `call` to a
	 * file, after `part` of its bytes.
	 */
	function killedIn(scope: { id: string }, size: number, bytes: number, write: string, call: number, part: number) {
		const code = `
			import fs from 'node:fs';
			import { syncBuiltinESMExports } from 'node:module';
			const { KVStore } = await import(${JSON.stringify(new URL('./index.mock.js', import.meta.url).href)});
			const store = new KVStore({ id: ${JSON.stringify(scope.id)} }, 'kv');
			const pad = 'x'.repeat(${bytes});
			await store.putBatch(Array.from({ length: ${size} }, (_, i) => ({ key: 'k' + i, value: { v: 'old', pad } })));
			let calls = 0;
			const { writeSync, writeFileSync } = fs;
			const kill = () => process.kill(process.pid, 'SIGKILL');
			fs.writeSync = (fd, data, offset, length, position) => {
				if (++calls < ${call}) return writeSync(fd, data, offset, length, position);
				writeSync(fd, data, offset, Math.floor(length * ${part}), position);
				kill();
			};
			fs.writeFileSync = (file, data, options) => {
				if (++calls < ${call}) return writeFileSync(file, data, options);
				writeFileSync(file, data.slice(0, Math.floor(data.length * ${part})), options);
				kill();
			};
			syncBuiltinESMExports();
			await ${write};`;
		const child = spawnSync(process.execPath, ['--input-type=module', '-e', code]);
		assert.equal(child.signal, 'SIGKILL', `write call ${call}: ${child.stderr}`);
	}

	const vOf = async (store: KVStore<unknown>) =>
		Object.fromEntries(
			Object.entries(await values(store)).map(([key, value]) => [key, (value as { v: string }).v]),
		);
	const old = (size: number) => Object.fromEntries(Array.from({ length: size }, (_, i) => [`k${i}`, 'old']));

	test('killed while it changes the file: every item is there, and the update once the new entry is complete', async () => {
		// The write calls of an update: the new entry, the spaces over the old one, the comma.
		for (const [call, part, k3] of [
			[1, 0.5, 'old'],
			[1, 1, 'new'],
			[2, 0.5, 'new'],
			[2, 1, 'new'],
			[3, 1, 'new'],
		] as const) {
			const scope = testScope();
			killedIn(scope, 20, 100, "store.put('k3', { v: 'new', pad })", call, part);
			const loaded = new KVStore<unknown>(scope, 'kv', { logger: recorder().logger });
			assert.deepEqual(await vOf(loaded), { ...old(20), k3 }, `write call ${call}, ${part} of it`);
		}
	});

	test('killed while it replaces the file: every item is there', async () => {
		for (const part of [0, 0.5, 1]) {
			const scope = testScope();
			// Two large items, so that an update of one makes a new file.
			killedIn(scope, 2, 100_000, "store.put('k1', { v: 'new', pad })", 1, part);
			const { warnings, logger } = recorder();
			assert.deepEqual(await vOf(new KVStore<unknown>(scope, 'kv', { logger })), old(2), `${part} of the write`);
			assert.deepEqual(warnings, []);
		}
	});

	test('an expired new entry does not bring back the entry that it was to replace', async () => {
		const scope = testScope();
		killedIn(scope, 20, 100, "store.put('k3', { v: 'new', pad }, { expiresAt: 1 })", 1, 1);
		const { k3: _, ...others } = old(20);
		assert.deepEqual(await vOf(new KVStore<unknown>(scope, 'kv', { logger: recorder().logger })), others);
	});
});
