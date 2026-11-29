import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Papa from 'papaparse';
import { separatedFile } from './validationSeparatedFile';

async function fixture(fn: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'coda-separation-test-'));
  try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('existing raw and predicted files exclude validation matches without changing originals', async () => fixture(async dir => {
  const val = path.join(dir, 'validation.csv');
  const raw = path.join(dir, 'raw.csv');
  const prediction = path.join(dir, 'prediction.csv');
  const valCsv = 'text,label\nHEALTH NOTE,yes\n';
  const rawCsv = 'id,text\n1, Health   note \n2,Other note\n3,health note\n';
  const predCsv = 'id,text,generated_label\n1, Health   note ,yes\n2,Other note,no\n3,health note,yes\n';
  await Promise.all([fs.writeFile(val, valCsv), fs.writeFile(raw, rawCsv), fs.writeFile(prediction, predCsv)]);
  const rawView = await separatedFile(raw, val, 'text', dir);
  const predView = await separatedFile(prediction, val, 'text', dir);
  assert.notEqual(rawView, raw);
  assert.notEqual(predView, prediction);
  const rawRows = Papa.parse<Record<string, string>>(await fs.readFile(rawView, 'utf8'), { header: true }).data;
  const predRows = Papa.parse<Record<string, string>>(await fs.readFile(predView, 'utf8'), { header: true }).data;
  assert.deepEqual(rawRows.map(row => row.id), ['2']);
  assert.deepEqual(predRows.map(row => [row.id, row.generated_label]), [['2', 'no']]);
  assert.equal(await fs.readFile(raw, 'utf8'), rawCsv);
  assert.equal(await fs.readFile(prediction, 'utf8'), predCsv);
  assert.equal(await separatedFile(raw, val, 'text', dir), rawView);
  await fs.writeFile(val, 'text,label\nOther note,yes\n');
  assert.notEqual(await separatedFile(raw, val, 'text', dir), rawView);
}));

test('supports generated validation text and a fully filtered dataset', async () => fixture(async dir => {
  const val = path.join(dir, 'val.csv'), raw = path.join(dir, 'all.csv');
  await fs.writeFile(val, '__evaluation_text,label\nOnly note,yes\n');
  await fs.writeFile(raw, 'text\nOnly note\n');
  const view = await separatedFile(raw, val, 'text', dir);
  const parsed = Papa.parse(await fs.readFile(view, 'utf8'), { header: true, skipEmptyLines: true });
  assert.deepEqual(parsed.data, []);
  assert.deepEqual(parsed.meta.fields, ['text']);
}));

test('fails closed if validation is empty or lacks note text', async () => fixture(async dir => {
  const val = path.join(dir, 'val.csv'), raw = path.join(dir, 'all.csv');
  await fs.writeFile(raw, 'text\nNote\n');
  await fs.writeFile(val, 'text,label\n');
  await assert.rejects(() => separatedFile(raw, val, 'text', dir));
  await fs.writeFile(val, 'text,label\n,yes\n');
  await assert.rejects(() => separatedFile(raw, val, 'text', dir));
}));
