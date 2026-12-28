import { closeSync, mkdirSync, openSync, unlinkSync, writeSync } from 'fs';
import { homedir } from 'os';
import { basename, extname, join, resolve } from 'path';
import { ValidationError } from '../errors.js';

/** A bare file name for --pi-out lands here. */
export const PI_FOLDER_NAME = 'pi-data';

export interface PiExport {
	path: string;
	rowCount: number;
	columns: string[];
}

/**
 * Resolves the --pi-out target. The name must contain `.pi.`: agent hooks
 * refuse to read such files, which is what keeps the real values away from
 * the model. Only .csv and .json are written.
 */
export function resolvePiPath(input: string, home: string = homedir()): string {
	const name = basename(input);
	if (!/\.pi\./i.test(name)) {
		throw new ValidationError(`The --pi-out file name must contain ".pi.", for example customers.pi.csv: "${name}" does not`);
	}
	const extension = extname(name).toLowerCase();
	if (extension !== '.csv' && extension !== '.json') {
		throw new ValidationError(`The --pi-out file must end in .csv or .json, not "${extension || '(none)'}"`);
	}
	if (name === input) {
		const folder = join(home, PI_FOLDER_NAME);
		mkdirSync(folder, { recursive: true });
		return join(folder, name);
	}
	return resolve(input);
}

function cellText(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (value instanceof Date) return value.toISOString();
	if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`;
	if (typeof value === 'object') return JSON.stringify(value);
	return String(value);
}

function csvCell(value: unknown): string {
	const text = cellText(value);
	return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function jsonValue(value: unknown): unknown {
	if (value === undefined) return null;
	if (value instanceof Date) return value.toISOString();
	if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`;
	if (typeof value === 'bigint') return value.toString();
	return value;
}

/** Unique keys for JSON objects: a repeated column name gets _2, _3, ... */
function uniqueNames(columns: readonly string[]): string[] {
	const seen = new Map<string, number>();
	return columns.map(name => {
		const count = (seen.get(name) ?? 0) + 1;
		seen.set(name, count);
		return count === 1 ? name : `${name}_${count}`;
	});
}

/**
 * The file content piece by piece: a header, then one chunk per row. Each
 * value is converted on its own, so a value that cannot be written is
 * reported by its column name only.
 */
function* chunks(path: string, columns: readonly string[], rows: readonly unknown[][]): Generator<string> {
	const failure = (column: string) => new ValidationError(`A value of column "${column}" cannot be written to the file`);
	if (extname(path).toLowerCase() === '.csv') {
		yield `﻿${columns.map(csvCell).join(',')}\r\n`;
		for (const row of rows) {
			yield `${columns.map((column, i) => {
				try { return csvCell(row[i]); } catch { throw failure(column); }
			}).join(',')}\r\n`;
		}
		return;
	}
	const keys = uniqueNames(columns);
	yield '[';
	for (let r = 0; r < rows.length; r++) {
		const fields = keys.map((key, i) => {
			try { return `${JSON.stringify(key)}: ${JSON.stringify(jsonValue(rows[r]![i])) ?? 'null'}`; } catch { throw failure(columns[i]!); }
		});
		yield `${r === 0 ? '' : ','}\n  {${fields.join(', ')}}`;
	}
	yield rows.length > 0 ? '\n]\n' : ']\n';
}

/**
 * Writes the rows to the resolved path. It never overwrites without force,
 * and a failed write removes the partial file. No message holds a row value.
 */
export function writePiFile(target: string, columns: readonly string[], rows: readonly unknown[][], options: { force: boolean }): PiExport {
	const path = resolvePiPath(target);

	let fd: number;
	try {
		// --force removes the old file first: writing into it would also write
		// through any other name (a hard link) that the file has.
		if (options.force) {
			try { unlinkSync(path); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
		}
		fd = openSync(path, 'wx', 0o600);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'EEXIST') {
			throw new ValidationError(`The file ${path} already exists`, undefined, ['Add --force to overwrite it, or choose another name']);
		}
		throw new ValidationError(`The file ${path} could not be created${code ? ` (${code})` : ''}`);
	}

	try {
		for (const chunk of chunks(path, columns, rows)) writeSync(fd, chunk, null, 'utf8');
		closeSync(fd);
	} catch (error) {
		try { closeSync(fd); } catch { /* already closed */ }
		try { unlinkSync(path); } catch { /* already gone */ }
		if (error instanceof ValidationError) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		throw new ValidationError(`The file ${path} could not be written${code ? ` (${code})` : ''}`);
	}
	return { path, rowCount: rows.length, columns: [...columns] };
}
