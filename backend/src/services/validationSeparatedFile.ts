import { createHash, randomUUID } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import Papa from 'papaparse';
import type { Task } from '@common/types/tasks';
import { getValDatasetPath } from '../utils/fileUpload';
import { separateDatasets } from '../utils/datasetSeparation';

/** Materialize an immutable filtered view without modifying a task's source or predictions. */
export async function separatedFile(inputPath: string, valPath: string, textColumn: string, outputDir: string): Promise<string> {
  const [input, validation] = await Promise.all([fs.readFile(inputPath, 'utf8'), fs.readFile(valPath, 'utf8')]);
  const preview = Papa.parse(validation, { header: true, preview: 1, skipEmptyLines: true });
  const fields = preview.meta.fields ?? [];
  if (!preview.data.length) throw new Error('Validation dataset is empty.');
  const valColumn = fields.includes(textColumn) ? textColumn : fields.includes('__evaluation_text') ? '__evaluation_text' : textColumn;
  const filtered = separateDatasets(input, validation, textColumn, valColumn, [], true, true);
  if (filtered.missingVal) throw new Error('Validation dataset contains empty matching text.');
  if (!filtered.removed) return inputPath;
  const digest = createHash('sha256').update('validation-view-v1\0').update(textColumn).update('\0').update(input).update('\0').update(validation).digest('hex');
  const outputPath = path.join(outputDir, `.validation-filtered-${digest}.csv`);
  try { await fs.access(outputPath); return outputPath; } catch { /* Create the immutable view. */ }
  await fs.mkdir(outputDir, { recursive: true });
  const temporary = path.join(outputDir, `.validation-filtered-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, filtered.csv, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, outputPath);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
  return outputPath;
}

export async function taskSeparatedFile(task: Task, inputPath: string): Promise<string> {
  // Dashboard-only imports do not contain a validation dataset to filter against.
  if (!task.valFile || task.dashboardOnly) return inputPath;
  const valName = path.basename(task.valFile);
  if (valName !== task.valFile) throw new Error('Invalid validation filename.');
  const textColumn = task.overlapTextColumn ?? task.columns?.[0] ?? 'text';
  return separatedFile(inputPath, getValDatasetPath(valName), textColumn, path.dirname(inputPath));
}
