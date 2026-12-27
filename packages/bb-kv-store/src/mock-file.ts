// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * The data file of the mock: `.cdk-blocks/local/data/{fullId}/store.json`.
 *
 * The file has a version, so that the loader can tell a file of an earlier
 * format from a damaged file:
 *
 * ```json
 * { "version": 2, "items": [{ "_bkv_pk": "a", "_bkv_value": "hello" }] }
 * ```
 *
 * Each entry of `items` is the exact DynamoDB item (see `item.ts`).
 *
 * {@link MockFile} writes the file. A write changes only the bytes of the items
 * that it touches: it adds the new text at the end of `items` and puts spaces
 * over the old text. The file is one JSON document after every write, and spaces
 * between entries mean nothing in JSON, so any reader of the format reads it. It
 * is never JSON with two entries of one key.
 *
 * The loader reads three formats:
 *
 * - Version 2, above. An entry that is not an item of the store (a corrupt
 *   entry) is left out. The loader keeps a copy of the file and reports it. It
 *   does the same for a file that is not whole, because a process died in the
 *   middle of a write: it reads the entries that are complete. When a key has
 *   two complete entries, the last one counts.
 * - Version 1, the `store.json` of `KVStore` before it took over
 *   `DistributedTable`: an object of key to JSON string, or of key to
 *   `{ value, ttl }`. It has no version field. The loader converts it, and
 *   first keeps a copy of the file as it was (`store.json.bak`). The store
 *   writes `store.json` again in the current format, and `LegacyKVStore` reads
 *   the items of release 0.4.0 from that copy.
 * - The `data.json` of `DistributedTable`: an array of `[serializedKey, item]`
 *   pairs. The loader reads it only when the directory has no `store.json`,
 *   and converts it.
 *
 * A conversion puts each entry through the layout of a write (`layoutItem`):
 * the key checks, the merge of the key into the value, and the layout checks.
 * It is all or nothing. A file in any other shape, or a file with an entry
 * that does not convert, is renamed to a `.bak` file and reported once at warn
 * level. The store then starts empty. The mock does not write over a file that
 * it cannot read.
 */
import { randomUUID } from 'node:crypto';
import {
	type BigIntStats,
	closeSync,
	copyFileSync,
	existsSync,
	fstatSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ChildLogger } from '@aws-cdk-blocks/bb-logger';
import { isPlainObject } from './errors.js';
import {
	compareByBaseKey,
	type Item,
	isStoredItem,
	itemExpired,
	type KeyModel,
	keyOfItem,
	layoutItem,
	serializeKey,
} from './item.js';
import { RELEASE_MODEL, RELEASE_PK, RELEASE_TTL, RELEASE_VALUE } from './legacy/layout.js';
import { nowEpochSeconds } from './ttl.js';

/** The name of the data file in the mock data directory of a store. */
const FILE_NAME = 'store.json';
/** The name of the data file that `DistributedTable` wrote. */
const TABLE_FILE_NAME = 'data.json';
/** The version that this code writes. Version 1 had no version field. */
const FILE_VERSION = 2;
/** The text before the first entry of `items`, as `JSON.stringify` with an indent of 2 writes it. */
const FILE_HEAD = `{\n  "version": ${FILE_VERSION},\n  "items": [`;
/** The text after the last entry of `items`. */
const FILE_TAIL = '\n  ]\n}';

/** What a data file holds, once it is read. */
interface FileContent {
	items: Item[];
	/** The number of entries of a version 2 file that are not items of the store. */
	dropped: number;
	/** Whether the items come from an earlier format. */
	converted: boolean;
	/** Whether the file is a version 2 file that is not whole, and `items` are the entries that are complete. */
	damaged: boolean;
}

/** The result of {@link loadMockFile}. */
export interface LoadedMockFile {
	/** The live items of the store, by serialized key. */
	items: Map<string, Item>;
	/** Whether the caller must write the file again: the load converted an earlier format, or did not keep every entry. */
	rewrite: boolean;
}

/**
 * Load the items of a store from its mock data directory. See the file comment
 * for the formats and for what happens to a file that cannot be read.
 */
export function loadMockFile(
	dir: string,
	model: KeyModel,
	log: Pick<ChildLogger, 'warn'>,
	context: Record<string, unknown>,
): LoadedMockFile {
	const storePath = join(dir, FILE_NAME);
	const tablePath = join(dir, TABLE_FILE_NAME);
	const hasStoreFile = existsSync(storePath);
	const source = hasStoreFile ? storePath : existsSync(tablePath) ? tablePath : undefined;
	if (source === undefined) return { items: new Map(), rewrite: false };

	const content = readContent(source, hasStoreFile ? readStoreFile : readTableFile, model);
	if (!content) {
		const backup = backupPath(source);
		renameSync(source, backup);
		log.warn(
			`KVStore mock: the data file ${source} is not in a format that this version can read. ` +
				`It was renamed to ${backup}, and the store starts empty.`,
			context,
		);
		return { items: new Map(), rewrite: false };
	}
	if (content.dropped > 0) {
		const backup = backupPath(source);
		copyFileSync(source, backup);
		log.warn(
			`KVStore mock: ${content.dropped} of the entries in the data file ${source} are not items of this store. ` +
				`The store left them out. ${backup} is a copy of the file as it was.`,
			context,
		);
	}
	if (content.damaged) {
		const backup = backupPath(source);
		copyFileSync(source, backup);
		log.warn(
			`KVStore mock: the data file ${source} is not whole, as after a process that stopped in the middle of a write. ` +
				`The store has the ${content.items.length} entries that are complete. ${backup} is a copy of the file as it was.`,
			context,
		);
	}
	if (hasStoreFile && content.converted) {
		// The caller writes `store.json` again, in the current format. Keep the
		// file of the release first (see `loadReleaseFile`).
		copyFileSync(source, backupPath(source));
	}
	// Drop an item whose expiry has passed, as DynamoDB does in the background.
	// Without this the store and its file only grow.
	// The last entry of a key counts even when it has expired, so an older entry
	// of the key does not come back.
	const now = nowEpochSeconds();
	const items = new Map(content.items.map((item) => [serializeKey(model, item), item]));
	for (const [key, item] of items) if (itemExpired(model, item, now)) items.delete(key);
	return { items, rewrite: content.converted || content.damaged || content.dropped > 0 };
}

// ── Writing ─────────────────────────────────────────────────────────────────

/**
 * The bytes of one entry in the file, from the comma before it (a space, for the
 * first entry) or the line break to its closing brace.
 */
interface Slot {
	start: number;
	end: number;
	/** The item that the entry holds. */
	item: Item;
}

/** What this process knows of the file that it wrote last. */
interface Layout {
	/** The entries by serialized key, in the order of the file. */
	slots: Map<string, Slot>;
	/** The first entry of the file. */
	first: Slot | undefined;
	/** An iterator over `slots`, at the entry after `first`. A new one would go over every deleted entry of the map again. */
	afterFirst: Iterator<Slot, undefined>;
	/** The sum of the sizes of the slots, in bytes. The rest of `items` is spaces. */
	liveBytes: number;
	/** The offset of {@link FILE_TAIL}. */
	tail: number;
	/** The file after that write. Other values now mean that something else wrote the file. */
	stats: BigIntStats;
}

/**
 * The writer of the data file of one store. Each write is in the hands of the
 * operating system when `write` returns.
 *
 * A process can die between any two bytes of a write, so the order is fixed: the
 * new entry is complete in the file before the old one goes, the comma before the
 * new entry comes last, and nothing writes over an entry with other content. What
 * such a stop can leave is a last entry that is cut short, an old entry that is
 * half spaces, or both entries of one key with no comma between two entries. None
 * of these is JSON, so a reader that does not know of them, such as the local
 * dashboard, does not take an old entry for the item. `loadMockFile` reads each of
 * them without the loss of a write that returned.
 *
 * The writer replaces the whole file, with a rename, when it does not know what
 * the file holds (the first write, or a write of another process since the last
 * one), and when the file would be more than half spaces.
 */
export class MockFile {
	private readonly path: string;
	private layout: Layout | undefined;

	constructor(dir: string) {
		this.path = join(dir, FILE_NAME);
	}

	/**
	 * Write the items of `keys` as they are in `items` now. A key that `items` does
	 * not have is removed from the file.
	 */
	write(items: ReadonlyMap<string, Item>, keys: Iterable<string>): void {
		// Known again only after a write that succeeds.
		const layout = this.layout;
		this.layout = undefined;
		const updated = layout !== undefined && updateFile(this.path, layout, items, new Set(keys));
		this.layout = updated ? layout : replaceFile(this.path, items);
	}

	/** Write every item, as a new file. */
	writeAll(items: ReadonlyMap<string, Item>): void {
		this.layout = undefined;
		this.layout = replaceFile(this.path, items);
	}
}

/** The text of an entry: a line break, and the item at the indent that it has in the file. */
function entryText(item: Item): string {
	// Two arrays around the item give the indent. Take their brackets off again.
	return JSON.stringify([[item]], null, 2).slice('[\n  ['.length, -'\n  ]\n]'.length);
}

/** Replace the file with one that holds `items`. A reader, or a crash, sees the old file or the new one. */
function replaceFile(path: string, items: ReadonlyMap<string, Item>): Layout {
	const slots = new Map<string, Slot>();
	const parts = [FILE_HEAD];
	let tail = FILE_HEAD.length;
	for (const [key, item] of items) {
		const text = slots.size === 0 ? entryText(item) : `,${entryText(item)}`;
		const start = tail;
		tail += Buffer.byteLength(text);
		slots.set(key, { start, end: tail, item });
		parts.push(text);
	}
	parts.push(FILE_TAIL);

	// A rename replaces a link and drops the file mode, so go through the link and keep the mode.
	const mode = statSync(path, { throwIfNoEntry: false })?.mode;
	const target = mode === undefined ? path : realpathSync(path);
	const temporary = `${target}.${randomUUID()}.tmp`;
	try {
		const text = parts.join('');
		writeFileSync(temporary, text, { flag: 'wx', mode });
		// Windows sets the final modification time when the file is closed.
		let stats = statSync(temporary, { bigint: true });
		if (!renameOver(temporary, target)) {
			writeFileSync(target, text);
			stats = statSync(target, { bigint: true });
			rmSync(temporary, { force: true });
		}
		const afterFirst = slots.values();
		return {
			slots,
			first: afterFirst.next().value,
			afterFirst,
			liveBytes: tail - FILE_HEAD.length,
			tail,
			stats,
		};
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

/** How many times {@link renameOver} tries a file that Windows reports busy, 50 ms apart. */
const BUSY_FILE_ATTEMPTS = 5;

/**
 * Rename `from` to `to`, which can exist. On Windows this fails with EPERM or
 * EBUSY while another program has `to` open: try again briefly, then return
 * `false`. Such a program can still let others write to the file.
 */
function renameOver(from: string, to: string): boolean {
	for (let attempt = 1; ; attempt++) {
		try {
			renameSync(from, to);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY')) throw error;
			if (attempt >= BUSY_FILE_ATTEMPTS) return false;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
		}
	}
}

/**
 * Change the entries of `keys` in the file and in `layout`. Returns `false` when
 * the whole file must be replaced. `layout` is then of no more use.
 */
function updateFile(
	path: string,
	layout: Layout,
	items: ReadonlyMap<string, Item>,
	keys: ReadonlySet<string>,
): boolean {
	const added: { key: string; slot: Slot }[] = [];
	const deleted: string[] = [];
	// The entries to add, without the comma before the first of them.
	let text = '';
	let tail = layout.tail;
	let removedBytes = 0;
	for (const key of keys) {
		const old = layout.slots.get(key);
		if (old) removedBytes += old.end - old.start;
		const item = items.get(key);
		if (item) {
			const entry = entryText(item);
			const start = tail;
			tail += 1 + Buffer.byteLength(entry);
			added.push({ key, slot: { start, end: tail, item } });
			text += text === '' ? entry : `,${entry}`;
		} else if (old) {
			deleted.push(key);
		}
	}
	const addedBytes = tail - layout.tail;
	const liveBytes = layout.liveBytes + addedBytes - removedBytes;
	const spaces = tail - FILE_HEAD.length - liveBytes;
	// The second test is for a write that touches much of the store, where a new
	// file costs less. It is always true for a store that is or becomes empty, so
	// an entry that is added here has one before it, and there is a first entry left.
	if (spaces > liveBytes || 2 * (addedBytes + removedBytes) > liveBytes) return false;

	let fd: number;
	try {
		fd = openSync(path, 'r+');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
	try {
		// The time of a file can be coarse, so another write can leave all three
		// values as they are. So also compare each range before a write over it.
		if (!sameFile(layout.stats, fstatSync(fd, { bigint: true }))) return false;
		if (!holds(fd, FILE_TAIL, layout.tail + FILE_TAIL.length)) return false;
		// While an old entry is still there, no comma: the file must not be JSON then.
		const replaces = text !== '' && removedBytes > 0;
		if (text !== '') writeAt(fd, Buffer.from((replaces ? ' ' : ',') + text + FILE_TAIL), layout.tail);
		for (const { key, slot } of added) if (!clearEntry(fd, layout, key, slot)) return false;
		for (const key of deleted) if (!clearEntry(fd, layout, key)) return false;
		if (replaces) writeAt(fd, Buffer.from(','), layout.tail);
	} finally {
		closeSync(fd);
	}
	layout.liveBytes = liveBytes;
	layout.tail = tail;
	// Another process can write between the check and here. If it replaced the
	// file, the bytes above went to a file that has no name any more.
	const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
	if (stats?.ino !== layout.stats.ino || stats.size !== BigInt(tail + FILE_TAIL.length)) return false;
	layout.stats = stats;
	return true;
}

/**
 * Put spaces over the entry of `key`, if it has one, and let `replacement`,
 * which is in the file already, take its place. Returns `false`, with no write,
 * when the file does not hold that entry there.
 */
function clearEntry(fd: number, layout: Layout, key: string, replacement?: Slot): boolean {
	const old = layout.slots.get(key);
	layout.slots.delete(key);
	if (replacement) layout.slots.set(key, replacement);
	if (!old) return true;
	let { end } = old;
	let text = entryText(old.item);
	if (old === layout.first) {
		// The comma of the entry that is first from now on goes too, in the same write.
		layout.first = layout.afterFirst.next().value;
		if (layout.first) {
			end = layout.first.start + 1;
			text += `${' '.repeat(layout.first.start - old.end)},`;
		}
	}
	if (!holds(fd, text, end)) return false;
	writeAt(fd, Buffer.alloc(end - old.start, ' '), old.start);
	return true;
}

/** Whether the bytes of the file that end at `end` are `text`. */
function holds(fd: number, text: string, end: number): boolean {
	const expected = Buffer.from(text);
	const actual = Buffer.alloc(expected.length);
	readSync(fd, actual, 0, actual.length, end - actual.length);
	return actual.equals(expected);
}

/** Whether nothing wrote the file between the two. */
function sameFile(a: BigIntStats, b: BigIntStats): boolean {
	return a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

/** Write all of `bytes` at `position`. One `writeSync` can write less than it is given. */
function writeAt(fd: number, bytes: Buffer, position: number): void {
	for (let done = 0; done < bytes.length; ) {
		done += writeSync(fd, bytes, done, bytes.length - done, position + done);
	}
}

// ── Reading ─────────────────────────────────────────────────────────────────

/** Read and interpret a file. `undefined` when the file is not JSON or is not in a format that `read` knows. */
function readContent(
	path: string,
	read: (parsed: unknown, model: KeyModel) => FileContent | undefined,
	model: KeyModel,
): FileContent | undefined {
	let text = '';
	try {
		text = readFileSync(path, 'utf8');
		return read(JSON.parse(text), model);
	} catch {
		// Not JSON, or an entry of an earlier format that the layout of a write refuses.
		return text.startsWith(FILE_HEAD) ? readDamagedFile(text, model) : undefined;
	}
}

/** The complete entries of a version 2 file that is not JSON as a whole. */
function readDamagedFile(text: string, model: KeyModel): FileContent {
	const items: Item[] = [];
	// JSON text has no line break inside a string, so a brace at the indent of an
	// entry is always the start or the end of an entry.
	for (const [entry] of text.matchAll(/^ {4}\{\n[\s\S]*?^ {4}\}/gm)) {
		try {
			const item: unknown = JSON.parse(entry);
			if (isStoredItem(model, item)) items.push(item);
		} catch {
			// Not a complete entry. The caller keeps a copy of the file.
		}
	}
	return { items, dropped: 0, converted: false, damaged: true };
}

/** Interpret a parsed `store.json`: the current format, or version 1. */
function readStoreFile(parsed: unknown, model: KeyModel): FileContent | undefined {
	if (!isPlainObject(parsed)) return undefined;
	if (parsed.version === FILE_VERSION && Array.isArray(parsed.items)) {
		const items = parsed.items.filter((entry): entry is Item => isStoredItem(model, entry));
		return { items, dropped: parsed.items.length - items.length, converted: false, damaged: false };
	}
	// Version 1: every entry is a JSON string, or `{ value, ttl }`. An entry of
	// any other shape throws, so a file that only looks like version 1 is not
	// converted in part.
	const items = Object.entries(parsed).map(([key, entry]) => {
		const { value, ttl } = versionOneEntry(entry);
		return layoutItem(model, key, JSON.parse(value), ttl);
	});
	return { items, dropped: 0, converted: true, damaged: false };
}

/** One entry of a version 1 file: the JSON text of the value, and the expiry in epoch seconds if it has one. */
function versionOneEntry(entry: unknown): { value: string; ttl: number | undefined } {
	if (typeof entry === 'string') return { value: entry, ttl: undefined };
	if (
		isPlainObject(entry) &&
		typeof entry.value === 'string' &&
		(entry.ttl === undefined || typeof entry.ttl === 'number') &&
		Object.keys(entry).every((name) => name === 'value' || name === 'ttl')
	) {
		return { value: entry.value, ttl: entry.ttl };
	}
	throw new Error('not an entry of a version 1 file');
}

/** Interpret a parsed `data.json` of `DistributedTable`: `[serializedKey, item]` pairs, for a store with a declared key. */
function readTableFile(parsed: unknown, model: KeyModel): FileContent | undefined {
	if (!Array.isArray(parsed) || !model.declared) return undefined;
	const items = parsed.map((pair) => {
		if (!Array.isArray(pair) || pair.length !== 2 || !isPlainObject(pair[1])) {
			throw new Error('not an entry of a table file');
		}
		const row = pair[1];
		return layoutItem(model, keyOfItem(model, row), row, undefined);
	});
	return { items, dropped: 0, converted: true, damaged: false };
}

/** A name for a file to set aside: `<path>.bak`, or `<path>.bak.2`, `.bak.3`, … when that name is taken. */
function backupPath(path: string): string {
	let name = `${path}.bak`;
	for (let n = 2; existsSync(name); n++) name = `${path}.bak.${n}`;
	return name;
}

// ── The data file of a release up to 0.4.0, for `LegacyKVStore` ─────────────

/**
 * Load the data file of a store of release 0.4.0 or earlier as the items of that
 * release, `{ pk, value: <JSON text>, ttl? }`, in key order.
 *
 * The file is `store.json`, if it is a version 1 file. If a `KVStore` of this
 * release loaded the directory first, with the old line of the app unchanged,
 * `store.json` is not that file any more. The loader converted it, or it could
 * not convert it and set it aside. In both cases the file of release 0.4.0 is a
 * copy, `store.json.bak`, and this function reads the copy. What that `KVStore`
 * wrote to the converted file is not read.
 *
 * An entry is read as release 0.4.0 reads it: a JSON string, or
 * `{ value, ttl }`. Any other entry is left out. Expired items stay, so
 * `includeExpired` works.
 *
 * This function does not write. When the directory holds a data file but no file
 * of release 0.4.0, it reports that once at warn level, and the store reads as
 * empty.
 */
export function loadReleaseFile(dir: string, log: Pick<ChildLogger, 'warn'>, context: Record<string, unknown>): Item[] {
	const candidates = releaseFileCandidates(dir);
	for (const path of candidates) {
		const items = readVersionOneFile(path);
		if (items) return items.sort((a, b) => compareByBaseKey(RELEASE_MODEL, a, b));
	}
	if (candidates.length > 0) {
		log.warn(
			`KVStore mock: ${candidates[0]} is not the data file of a KVStore release up to 0.4.0, and the directory holds no copy of one. ` +
				'LegacyKVStore reads the store as empty, and leaves the files as they are.',
			context,
		);
	}
	return [];
}

/** `store.json`, and then the files that a loader set aside (`store.json.bak`, `.bak.2`, …), oldest first. Only those that exist. */
function releaseFileCandidates(dir: string): string[] {
	const storePath = join(dir, FILE_NAME);
	const paths = existsSync(storePath) ? [storePath] : [];
	for (let n = 1; ; n++) {
		const backup = n === 1 ? `${storePath}.bak` : `${storePath}.bak.${n}`;
		if (!existsSync(backup)) return paths;
		paths.push(backup);
	}
}

/** The items of a version 1 file. `undefined` when the file is not JSON, is not an object, or is a current file. */
function readVersionOneFile(path: string): Item[] | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return undefined;
	}
	if (!isPlainObject(parsed) || (parsed.version === FILE_VERSION && Array.isArray(parsed.items))) return undefined;
	const items: Item[] = [];
	for (const [key, entry] of Object.entries(parsed)) {
		if (typeof entry === 'string') {
			items.push(releaseItem(key, entry, undefined));
		} else if (isPlainObject(entry) && typeof entry.value === 'string') {
			items.push(releaseItem(key, entry.value, typeof entry.ttl === 'number' ? entry.ttl : undefined));
		}
	}
	return items;
}

function releaseItem(key: string, value: string, ttl: number | undefined): Item {
	return ttl === undefined
		? { [RELEASE_PK]: key, [RELEASE_VALUE]: value }
		: { [RELEASE_PK]: key, [RELEASE_VALUE]: value, [RELEASE_TTL]: ttl };
}

/** Write the items of a release to the data file of the store, as a version 1 file: the format of that release. */
export function saveReleaseFile(dir: string, items: Iterable<Item>): void {
	const entries: Record<string, unknown> = {};
	for (const item of items) {
		const value = item[RELEASE_VALUE];
		entries[item[RELEASE_PK] as string] = RELEASE_TTL in item ? { value, ttl: item[RELEASE_TTL] } : value;
	}
	writeFileSync(join(dir, FILE_NAME), JSON.stringify(entries, null, 2));
}
