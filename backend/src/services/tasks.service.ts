import { taskSeparatedFile } from "./validationSeparatedFile";
import { Request, Response } from "express";
import { CreateAutoLabelTaskRequest, CreateTaskRequest, StartAutoLabelJobRequest, Task } from "@common/types/tasks";
import { AnonymizeConfig } from "@common/types/anonymize";
import { getCollection } from "./database.service";
import {
  fileExists,
  restFileExists,
  valFileExists,
  guideFileExists,
  ensureRestDatasetsDir,
  ensureValDatasetsDir,
  getRestDatasetPath,
  getValDatasetPath,
  ensureUploadsDir,
  generateUploadFilename,
  getUploadsPath,
  ensureAnnotationOutputsDir,
  getAnnotationOutputPath,
} from "../utils/fileUpload";
import { ObjectId } from "mongodb";
import Papa from "papaparse";
import fs from "fs/promises";
import path from "path";
import dotenv from "dotenv";
import axios from "axios";
import zlib from "zlib";
import { randomInt, randomUUID } from "crypto";
import { AnnotationItem } from "@common/types/annotations";
import { createDemoBaseline } from "../utils/demoBaseline";
import { configuredLabelResolver, parseEvaluationLabels } from "@common/utils/evaluationLabels";
import { generateGuideBatch } from "./evaluationBuilder.jobs";
import { separateDatasets } from "../utils/datasetSeparation";
dotenv.config();

interface TaskValidation {
  valid: boolean;
  errors: string[];
}

export interface AuthRequest extends Request {
  user?: {
    userId: string;
    email: string;
    username: string;
  };
}

const TASKS_COLLECTION = process.env.TASKS_COLLECTION_NAME || "TaskDetails";
const ANNOTATION_COLLECTION =
  process.env.ANNOTATION_COLLECTION_NAME || "AnnotationDetails";
const ANONYMIZE_CONFIG_COLLECTION = "AnonymizeConfig";
const CONFIG_DOC_ID = "global";

const TASK_JSON_REQUIRED_KEYS = ["taskname", "description"];
const GENERATED_CODEBOOKS_DIR = "generated_codebooks";
const ML_BASE_URL = process.env.ML_SERVICE_URL || "http://localhost:8000";
// Backstop so a hung ML request can't leave a task pending forever. A dropped
// connection (e.g. pybackend restart) already rejects fast; this bounds true hangs.
// Default total number of samples to draw when the request doesn't specify one.
const DEFAULT_COVERAGE_SAMPLES = Number(process.env.DEFAULT_COVERAGE_SAMPLES) || 15;

function toSafeFilename(value: string): string {
  return value
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

async function ensureUniqueFilePath(
  dir: string,
  baseName: string,
  ext: string,
): Promise<string> {
  const basePath = path.join(dir, `${baseName}${ext}`);
  try {
    await fs.access(basePath);
  } catch {
    return basePath;
  }

  let counter = 1;
  while (true) {
    const candidate = path.join(dir, `${baseName} ${counter}${ext}`);
    try {
      await fs.access(candidate);
      counter += 1;
    } catch {
      return candidate;
    }
  }
}

/**
 * Fetches the global anonymize config from DB (or returns null if none exists)
 */
async function getAnonymizeConfigFromDB(): Promise<AnonymizeConfig | null> {
  try {
    const collection = getCollection<AnonymizeConfig>(
      ANONYMIZE_CONFIG_COLLECTION,
    );
    return await collection.findOne({ _id: CONFIG_DOC_ID as any });
  } catch (error) {
    console.error("Error fetching anonymize config:", error);
    return null;
  }
}

function parseCsvBuffer(buffer: Buffer): any[] {
  try {
    const csvText = buffer.toString("utf-8");
    const parseResult = Papa.parse(csvText, {
      header: true,
      skipEmptyLines: true,
      dynamicTyping: false,
    });

    if (parseResult.errors.length > 0) {
      console.warn("CSV parsing warnings:", parseResult.errors);
    }

    return Array.isArray(parseResult.data) ? parseResult.data : [];
  } catch (error) {
    console.error("Error in parseCsvBuffer:", error);
    throw error;
  }
}

// Read ONLY the header row of a CSV (Papa `preview` stops after one row) so large
// uploads don't get fully materialized on the event loop just to validate columns.
function getCsvColumns(buffer: Buffer): string[] {
  const result = Papa.parse(buffer.toString("utf-8"), {
    header: true,
    preview: 1,
    skipEmptyLines: true,
  });
  return ((result.meta?.fields as string[] | undefined) ?? []).map((f) => f);
}

// Approximate a CSV's data-row count by scanning newlines — cheap and non-blocking
// vs. building every row object. Used only for the informational upload summary,
// so exactness (quoted fields with embedded newlines) is not required.
function countCsvDataRows(buffer: Buffer): number {
  if (buffer.length === 0) return 0;
  let newlines = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (buffer[i] === 0x0a) newlines++;
  }
  const endsWithNewline = buffer[buffer.length - 1] === 0x0a;
  const lines = endsWithNewline ? newlines : newlines + 1;
  return Math.max(0, lines - 1); // exclude the header row
}

function parseTaskJson(buffer: Buffer): {
  name: string;
  description: string;
  type: Task["type"];
} {
  try {
    const raw = buffer.toString("utf-8");
    const taskJson = JSON.parse(raw) as {
      taskname?: string;
      taskName?: string;
      name?: string;
      description?: string;
      type?: string;
    };

    const name = taskJson.taskname || taskJson.taskName || taskJson.name || "";
    const description = taskJson.description || "";
    const type: Task["type"] =
      taskJson.type === "Single-class" ? "Single-class" : "Multiclass";

    if (!name.trim() || !description.trim()) {
      throw new Error(
        `Task JSON must include ${TASK_JSON_REQUIRED_KEYS.join(", ")}`,
      );
    }

    return { name: name.trim(), description: description.trim(), type };
  } catch (error) {
    console.error("Error in parseTaskJson:", error);
    throw error;
  }
}

function parseLabelsJson(buffer: Buffer) {
  try {
    const raw = buffer.toString("utf-8");
    const labelsJson = JSON.parse(raw) as {
      labels?: Array<{
        name?: string;
        description?: string;
        definition?: string;
        keywords?: string[];
        guidelines?: unknown;
        requiresEvidence?: boolean;
      }>;
    };

    const labels = Array.isArray(labelsJson.labels) ? labelsJson.labels : [];
    if (labels.length === 0) {
      throw new Error("Labels JSON must include a non-empty labels array");
    }

    const seen = new Set<string>();
    return labels.map((label, idx) => {
      const name = label.name?.trim() || "";
      const definition = label.description?.trim() || label.definition?.trim() || "";
      const keywords = Array.isArray(label.keywords)
        ? label.keywords.filter((kw) => typeof kw === "string").map((kw) => kw.trim()).filter(Boolean)
        : [];
      const guidelines = Array.isArray(label.guidelines)
        ? label.guidelines
            .map((item) => (typeof item === "string" ? item.trim() : ""))
            .filter(Boolean)
            .join("\n")
        : typeof label.guidelines === "string"
          ? label.guidelines.trim()
          : undefined;

      if (!name || !definition || seen.has(name)) {
        throw new Error(
          `Label ${idx + 1} must include a unique name and description`,
        );
      }

      seen.add(name);
      return {
        name,
        definition,
        keywords,
        requiresEvidence: label.requiresEvidence !== false,
        ...(guidelines ? { guidelines } : {}),
      };
    });
  } catch (error) {
    console.error("Error in parseLabelsJson:", error);
    throw error;
  }
}

function getRowTextValue(row: Record<string, unknown>): string {
  const candidates = ["text", "clean_text", "raw_text"];
  for (const key of candidates) {
    const value = row[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

function getColumnsFromRows(rows: Array<Record<string, unknown>>): string[] {
  if (rows.length === 0) return [];
  const clean_cols = Object.keys(rows[0]).filter(
    (key) => String(key).trim() !== "",
  );
  return clean_cols;
}

// On boot, any task still "sampling_pending" is orphaned: its in-flight sampling
// request died with the previous process (there is no running job to resume). Mark
// them failed so the UI stops spinning. New tasks created after boot are unaffected.
export async function failOrphanedSampling() {
  try {
    const coll = getCollection<Task>(TASKS_COLLECTION);
    const res = await coll.updateMany(
      { status: "sampling_pending", evaluationBuild: { $exists: false } },
      {
        $set: {
          status: "sampling_error",
          updatedAt: new Date().toISOString(),
        } as Partial<Task>,
      },
    );
    await coll.updateMany(
      { "evaluationBuild.phase": { $in: ["sampling", "freezing"] } },
      { $set: { "evaluationBuild.phase": "error", "evaluationBuild.error": "Sampling was interrupted by a restart. Retry to resume from saved reviews." } },
    );
    await coll.updateMany(
      { guideSamplingJobId: { $exists: true } },
      { $unset: { guideSamplingJobId: "", guideSamplingStartedAt: "" } },
    );
    // This native deployment has one Node worker. Its validation requests died on restart.
    await coll.updateMany({ baselineStatus: "running" }, { $set: { baselineStatus: "failed" } });
    // Reattach to accepted Python jobs. A restarted Python worker reports lost jobs as failed.
    for await (const task of coll.find({ finalInferenceStatus: "running" })) {
      if (task.finalInferenceRunId) void watchFinalInference(String(task._id), task.userID, task.finalInferenceRunId);
    }
    if (res.modifiedCount > 0) {
      console.log(
        `[startup] Marked ${res.modifiedCount} orphaned sampling_pending task(s) as sampling_error`,
      );
    }
  } catch (error) {
    console.error("[startup] failOrphanedSampling error:", error);
  }
}

// Validates task creation request payload
function validateTaskPayload(payload: CreateTaskRequest): TaskValidation {
  const errors: string[] = [];

  if (!payload.name || payload.name.trim().length === 0) {
    errors.push("Task name is required");
  }

  if (!payload.description || payload.description.trim().length === 0) {
    errors.push("Task description is required");
  }

  if (!payload.type || !["Multiclass", "Single-class"].includes(payload.type)) {
    errors.push("Task type must be either 'Multiclass' or 'Single-class'");
  }

  if (!Array.isArray(payload.labels) || payload.labels.length === 0) {
    errors.push("At least one label is required");
  } else {
    payload.labels.forEach(
      (label: { name?: string; keywords?: string[] }, idx: number) => {
        if (!label.name || label.name.trim().length === 0) {
          errors.push(`Label ${idx + 1}: Label name is required`);
        }
        if (!Array.isArray(label.keywords) || label.keywords.length === 0) {
          errors.push(
            `Label ${idx + 1}: Keywords must be an array and must contain at least one keyword`,
          );
        }
      },
    );
  }

  if (!payload.file || payload.file.trim().length === 0) {
    errors.push("File path is required");
  } else if (!fileExists(payload.file)) {
    errors.push("File does not exist or has been deleted");
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

// Creates a new task and stores it in the TaskDetails collection
export async function createTask(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;

  if (!userID) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized - user not authenticated",
    });
  }

  try {
    const payload: CreateTaskRequest = {
      name: req.body.name,
      description: req.body.description,
      type: req.body.type,
      labels: req.body.labels,
      codebook: Array.isArray(req.body.codebook)
        ? req.body.codebook
        : undefined,
      codebookSourceTaskId:
        typeof req.body.codebookSourceTaskId === "string"
          ? req.body.codebookSourceTaskId
          : undefined,
      codebookSourceTaskName:
        typeof req.body.codebookSourceTaskName === "string"
          ? req.body.codebookSourceTaskName
          : undefined,
      file: req.body.file,
      columns: req.body.columns,
      userID: userID,
    };

    // Validate payload
    const validation = validateTaskPayload(payload);
    if (!validation.valid) {
      return res.status(400).json({
        success: false,
        message: "Task Creation Validation failed",
        errors: {
          payload: validation.errors,
        },
      });
    }

    const taskDetailsCollection = getCollection<Task>(TASKS_COLLECTION);
    const taskId = req.body.taskId?.toString().trim();

    console.log(`[createTask] userID: ${userID}, taskId in request: ${taskId}`);

    // Create task document
    const taskData: Omit<Task, "_id"> = {
      name: payload.name,
      description: payload.description,
      type: payload.type,
      labels: payload.labels,
      ...(Array.isArray(payload.codebook)
        ? { codebook: payload.codebook }
        : {}),
      ...(payload.codebookSourceTaskId
        ? { codebookSourceTaskId: payload.codebookSourceTaskId }
        : {}),
      ...(payload.codebookSourceTaskName
        ? { codebookSourceTaskName: payload.codebookSourceTaskName }
        : {}),
      file: payload.file,
      columns: payload.columns,
      userID: userID,
      labelColumn: "",
      modelName: "",
      status:
        req.body.status === "sampling_pending" ||
        req.body.status === "sampling_error" ||
        req.body.status === "ready"
          ? req.body.status
          : "ready",
      createdAt: req.body.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    if (taskId) {
      console.log(`[createTask] Attempting update for taskId: ${taskId}`);
      const updateDoc: Partial<Task> = {
        name: taskData.name,
        description: taskData.description,
        type: taskData.type,
        labels: taskData.labels,
        file: taskData.file,
        columns: taskData.columns,
        userID: taskData.userID,
        status: taskData.status,
        updatedAt: taskData.updatedAt,
      };

      if (Array.isArray(payload.codebook)) {
        updateDoc.codebook = payload.codebook;
      }

      if (payload.codebookSourceTaskId) {
        updateDoc.codebookSourceTaskId = payload.codebookSourceTaskId;
      }

      if (payload.codebookSourceTaskName) {
        updateDoc.codebookSourceTaskName = payload.codebookSourceTaskName;
      }

      const result = await taskDetailsCollection.updateOne(
        { _id: new ObjectId(taskId) as any, userID: userID },
        { $set: updateDoc },
      );
      console.log(
        `[createTask] Update result: matchedCount=${result.matchedCount}, modifiedCount=${result.modifiedCount}`,
      );

      if (result.matchedCount === 0) {
        return res.status(404).json({
          success: false,
          message: "Task not found or you don't have permission to update it",
        });
      }

      return res.status(200).json({
        success: true,
        message: "Task updated successfully",
        taskId: taskId,
        task: {
          _id: taskId,
          ...taskData,
        },
      });
    }

    console.log(`[createTask] No taskId provided, performing insertOne`);
    const result = await taskDetailsCollection.insertOne(taskData);
    console.log(`[createTask] insertOne success: ${result.insertedId}`);

    return res.status(201).json({
      success: true,
      message: "Task created successfully",
      taskId: result.insertedId.toString(),
      task: {
        _id: result.insertedId.toString(),
        ...taskData,
      },
    });
  } catch (error: any) {
    console.error("Error creating task:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to create task",
    });
  }
}

// Retrieves all tasks for a specific user
export async function getUserTasks(req: AuthRequest, res: Response) {
  try {
    const userID = req.user?.userId;

    if (!userID) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - user not authenticated",
      });
    }

    const taskDetailsCollection = getCollection<Task>("TaskDetails");
    const tasks = await taskDetailsCollection
      .find({ userID: userID })
      .toArray();
    const tasksWithStatus = tasks.map((task) => ({
      ...task,
      status: task.status ?? "ready",
    }));

    return res.status(200).json({
      success: true,
      tasks: tasksWithStatus,
      count: tasksWithStatus.length,
    });
  } catch (error: any) {
    console.error("Error retrieving tasks:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to retrieve tasks",
    });
  }
}

// Retrieves all tasks for a specific user
export async function getTaskByID(req: AuthRequest, res: Response) {
  try {
    const userID = req.user?.userId;
    const { taskId } = req.params;

    if (!userID) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - user not authenticated",
      });
    }

    if (!taskId) {
      return res.status(400).json({
        success: false,
        message: "Invalid - No task ID found",
      });
    }
    const taskDetailsCollection = getCollection<Task>(TASKS_COLLECTION);
    const task = await taskDetailsCollection.findOne({
      _id: new ObjectId(taskId) as any,
      userID: userID,
    });

    if (!task) {
      return res.status(404).json({
        success: false,
        message: "Task not found",
      });
    }

    let demoBaseline = task.demoBaseline;
    if (!demoBaseline && task.valFile) {
      try {
        const rows = parseCsvBuffer(await fs.readFile(getValDatasetPath(path.basename(task.valFile))));
        demoBaseline = createDemoBaseline(rows, task.columns?.[0] ?? "text", task.labelColumn, task.labels.map((label) => label.name));
      } catch {
        // Older tasks without an accessible evaluation CSV remain partial.
      }
    }

    return res.status(200).json({
      success: true,
      task: {
        ...task,
        demoBaseline,
        status: task.status ?? "ready",
      },
    });
  } catch (error: any) {
    console.error("Error retrieving task:", error);
    return res.status(500).json({
      success: false,
      error: error.message || "Failed to retrieve task",
    });
  }
}

// Summarize the uploaded labeled evaluation set; full-dataset inference is not required.
export async function downloadTaskDataset(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  const { taskId, kind } = req.params;
  if (!userID) return res.status(401).json({ success: false, message: "Unauthorized" });
  if (!ObjectId.isValid(taskId) || !["d_val", "d_all"].includes(kind)) return res.status(400).json({ success: false, message: "Invalid dataset request" });
  const task = await getCollection<Task>(TASKS_COLLECTION).findOne({ _id: new ObjectId(taskId) as any, userID });
  if (!task) return res.status(404).json({ success: false, message: "Task not found" });
  const filename = kind === "d_val" ? task.valFile : (task.restFile ?? task.file);
  if (!filename || path.basename(filename) !== filename) return res.status(404).json({ success: false, message: "Dataset not found" });
  const file = kind === "d_val" ? getValDatasetPath(filename) : getUploadsPath(filename);
  try {
    const download = kind === "d_all" ? await taskSeparatedFile(task, file) : file;
    return res.download(download, `${kind}-${taskId}.csv`);
  } catch {
    return res.status(500).json({ success: false, message: "Unable to exclude validation records from the dataset." });
  }
}

export async function saveTaskCodebook(req: AuthRequest, res: Response) {
  try {
    const userID = req.user?.userId;
    const { taskId, codebook, batchNumber } = req.body as {
      taskId?: string;
      codebook?: unknown;
      batchNumber?: unknown;
    };

    if (!userID) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - user not authenticated",
      });
    }

    if (!taskId) {
      return res.status(400).json({
        success: false,
        message: "Invalid - No task ID found",
      });
    }

    if (!Array.isArray(codebook)) {
      return res.status(400).json({
        success: false,
        message: "Invalid codebook payload",
      });
    }

    if (batchNumber !== undefined && (!Number.isInteger(batchNumber) || Number(batchNumber) < 1 || Number(batchNumber) > 1000 || codebook.some((rule) => typeof rule !== "string"))) {
      return res.status(400).json({ success: false, message: "Invalid batch snapshot" });
    }

    const taskDetailsCollection = getCollection<Task>(TASKS_COLLECTION);
    if (batchNumber !== undefined) {
      const key = String(batchNumber);
      const existing = await taskDetailsCollection.findOne({ _id: new ObjectId(taskId) as any, userID });
      if (!existing) return res.status(404).json({ success: false, message: "Task not found" });
      const prior = existing.codebookVersions?.[key];
      if (prior && JSON.stringify(prior.codebook) !== JSON.stringify(codebook)) {
        return res.status(409).json({ success: false, message: "This batch already has a different saved codebook." });
      }
      if (prior) return res.status(200).json({ success: true, message: "Batch codebook already saved" });
      const saved = await taskDetailsCollection.updateOne(
        { _id: new ObjectId(taskId) as any, userID, [`codebookVersions.${key}`]: { $exists: false } },
        { $set: { codebook, updatedAt: new Date().toISOString(), [`codebookVersions.${key}`]: { batch: Number(batchNumber), codebook, savedAt: new Date().toISOString() } } },
      );
      if (!saved.modifiedCount) return res.status(409).json({ success: false, message: "Batch snapshot was saved concurrently. Refresh and retry." });
      return res.status(200).json({ success: true, message: "Batch codebook saved" });
    }
    const result = await taskDetailsCollection.updateOne(
      { _id: new ObjectId(taskId) as any, userID: userID },
      {
        $set: {
          codebook,
          updatedAt: new Date().toISOString(),
        },
      },
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Task not found or you don't have permission to update it",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Codebook saved",
    });
  } catch (error: any) {
    console.error("Error saving codebook:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to save codebook",
    });
  }
}

// Mark a codebook-development task as complete (review finished). After this the
// codebook + sample review are locked read-only in the UI.
export async function markCodebookComplete(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  const { taskId, metricsFiles } = req.body as {
    taskId?: string;
    metricsFiles?: { sample?: string; batch?: string; metadata?: string };
  };

  if (!userID) return res.status(401).json({ success: false, message: "Unauthorized" });
  if (!taskId) return res.status(400).json({ success: false, message: "taskId is required" });

  try {
    const collection = getCollection<Task>(TASKS_COLLECTION);
    const result = await collection.updateOne(
      { _id: new ObjectId(taskId) as any, userID },
      {
        $set: {
          codebookComplete: true,
          completedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          ...(metricsFiles ? { metricsFiles } : {}),
        },
      },
    );
    if (result.matchedCount === 0) {
      return res.status(404).json({ success: false, message: "Task not found" });
    }
    return res.status(200).json({ success: true });
  } catch (error: any) {
    console.error("Error marking codebook complete:", error);
    return res
      .status(500)
      .json({ success: false, message: error.message || "Failed to mark complete" });
  }
}

// Persist the server path of the final full-dataset (d_all) inference output so
// it survives a reload and can be re-downloaded.
export async function saveFinalInferenceResult(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  const { taskId, outputFile } = req.body as { taskId?: string; outputFile?: string };

  if (!userID) return res.status(401).json({ success: false, message: "Unauthorized" });
  if (!taskId) return res.status(400).json({ success: false, message: "taskId is required" });
  if (!outputFile) return res.status(400).json({ success: false, message: "outputFile is required" });
  if (!ObjectId.isValid(taskId)) return res.status(400).json({ success: false, message: "Invalid task ID" });
  const safeOutputFile = path.basename(outputFile);
  if (!safeOutputFile.startsWith(annotationOutputPrefix(userID, taskId))) {
    return res.status(400).json({ success: false, message: "Output file does not belong to this task" });
  }

  try {
    const collection = getCollection<Task>(TASKS_COLLECTION);
    const result = await collection.updateOne(
      { _id: new ObjectId(taskId) as any, userID },
      { $set: { finalInferenceFile: safeOutputFile, updatedAt: new Date().toISOString() } },
    );
    if (result.matchedCount === 0) {
      return res.status(404).json({ success: false, message: "Task not found" });
    }
    return res.status(200).json({ success: true });
  } catch (error: any) {
    console.error("Error saving final inference result:", error);
    return res
      .status(500)
      .json({ success: false, message: error.message || "Failed to save result" });
  }
}

export async function exportCodebookSnapshot(req: AuthRequest, res: Response) {
  try {
    const userID = req.user?.userId;
    const { taskId, codebook, lastPrompt } = req.body as {
      taskId?: string;
      codebook?: unknown;
      lastPrompt?: unknown;
    };

    if (!userID) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - user not authenticated",
      });
    }

    if (!taskId) {
      return res.status(400).json({
        success: false,
        message: "Invalid - No task ID found",
      });
    }

    if (!Array.isArray(codebook)) {
      return res.status(400).json({
        success: false,
        message: "Invalid codebook payload",
      });
    }

    if (lastPrompt != null && typeof lastPrompt !== "string") {
      return res.status(400).json({
        success: false,
        message: "Invalid last prompt payload",
      });
    }

    const taskDetailsCollection = getCollection<Task>(TASKS_COLLECTION);
    const task = await taskDetailsCollection.findOne({
      _id: new ObjectId(taskId) as any,
      userID: userID,
    });

    if (!task) {
      return res.status(404).json({
        success: false,
        message: "Task not found or you don't have permission to update it",
      });
    }

    const projectRoot = path.resolve(__dirname, "../../../");
    const outputDir = path.join(projectRoot, GENERATED_CODEBOOKS_DIR);
    await fs.mkdir(outputDir, { recursive: true });

    const safeName = toSafeFilename(task.name || "task") || "task";
    const baseName = `${safeName}_codebook_and_prompt`;
    const filePath = await ensureUniqueFilePath(outputDir, baseName, ".txt");
    const filename = path.basename(filePath);

    const codebookText = (codebook as string[])
      .map((rule) => `- ${rule}`)
      .join("\n");
    const content = [
      "## CODEBOOK ##",
      codebookText,
      "",
      "## LAST PROMPT ##",
      typeof lastPrompt === "string" ? lastPrompt : "",
      "",
    ].join("\n");

    await fs.writeFile(filePath, content, "utf-8");

    return res.status(200).json({
      success: true,
      filename,
    });
  } catch (error: any) {
    console.error("Error exporting codebook snapshot:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to export codebook",
    });
  }
}

/*
 * Handles CSV file upload using multer
 * Returns the stored filename to be used in task creation
 */
export async function uploadTaskFile(req: AuthRequest, res: Response) {
  try {
    const userID = req.user?.userId;

    if (!userID) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - user not authenticated",
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "No file provided",
      });
    }

    ensureUploadsDir();
    const filename = generateUploadFilename(req.file.originalname);
    const outputPath = getUploadsPath(filename);
    await fs.writeFile(outputPath, req.file.buffer, "utf-8");

    return res.status(200).json({
      success: true,
      message: "File uploaded successfully",
      filePath: filename,
    });
  } catch (error: any) {
    console.error("Error uploading file:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to upload file",
      error: error,
    });
  }
}

/** Create an owner-scoped analysis task without starting an ML workflow. */
export async function createDashboardTask(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  if (!userID) return res.status(401).json({ success: false, message: "Unauthorized" });
  const files = req.files as Record<string, Express.Multer.File[]> | undefined;
  const csv = files?.dataset?.[0];
  const secondLabels = files?.second_labels_json?.[0];
  const secondColumn = String(req.body.second_label_column ?? "").trim();
  let secondIndicator: Task["secondIndicator"];
  const labelsFile = files?.labels_json?.[0];
  const taskFile = files?.task_json?.[0];
  const textColumn = String(req.body.text_column ?? "").trim();
  const labelColumn = String(req.body.label_column ?? "").trim();
  if (!csv || !labelsFile || !textColumn || !labelColumn)
    return res.status(400).json({ success: false, message: "Provide a labeled CSV, labels JSON, and exact text and prediction column names." });
  let taskInfo: ReturnType<typeof parseTaskJson>;
  let labels: ReturnType<typeof parseLabelsJson>;
  try {
    taskInfo = taskFile ? parseTaskJson(taskFile.buffer) : {
      name: String(req.body.task_name ?? "").trim(),
      description: String(req.body.task_description ?? "").trim(),
      type: req.body.task_type === "Single-class" ? "Single-class" : "Multiclass",
    };
    if (!taskInfo.name || !taskInfo.description) throw new Error("Task name and description are required.");
    labels = parseLabelsJson(labelsFile.buffer);
    const columns = getCsvColumns(csv.buffer);
    if (!columns.includes(textColumn)) throw new Error(`The CSV has no "${textColumn}" text column.`);
    if (!columns.includes(labelColumn)) throw new Error(`The CSV has no "${labelColumn}" prediction column.`);
    if (secondLabels || secondColumn) {
      if (!secondLabels || !secondColumn) throw new Error("Provide both a prediction column and labels JSON for the second indicator.");
      if (secondColumn === labelColumn) throw new Error("Choose a different prediction column for each indicator.");
      if (!columns.includes(secondColumn)) throw new Error(`The CSV has no "${secondColumn}" prediction column.`);
      secondIndicator = { labelColumn: secondColumn, labels: parseLabelsJson(secondLabels.buffer) };
    }
    if (!countCsvDataRows(csv.buffer)) throw new Error("The CSV must contain at least one record.");
  } catch (error) {
    return res.status(400).json({ success: false, message: error instanceof Error ? error.message : "Invalid uploaded files." });
  }
  const filename = generateUploadFilename(csv.originalname);
  const filePath = getUploadsPath(filename);
  try {
    ensureUploadsDir();
    await fs.writeFile(filePath, csv.buffer);
    const task: Omit<Task, "_id"> = {
      ...taskInfo, labels, labelColumn, ...(secondIndicator && { secondIndicator }), modelName: "", userID, columns: [textColumn],
      file: filename, restFile: filename, inputFileName: csv.originalname,
      labelsJsonRaw: labelsFile.buffer.toString("utf-8"),
      taskJsonRaw: taskFile?.buffer.toString("utf-8") ?? JSON.stringify(taskInfo),
      dashboardOnly: true, status: "ready", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const result = await getCollection<Task>(TASKS_COLLECTION).insertOne(task);
    return res.status(201).json({ success: true, taskId: result.insertedId.toString(), task: { ...task, _id: result.insertedId.toString() } });
  } catch (error) {
    await fs.unlink(filePath).catch(() => {});
    console.error("Error creating dashboard:", error);
    return res.status(500).json({ success: false, message: "Could not create dashboard." });
  }
}

/*
 * Uploads D_val, D_all, task JSON, and labels JSON
 * D_all in rest_datasets, D_val in val_datasets
 * Creates the task and queues sampling
 */
export async function uploadTaskBundle(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  console.log(`[uploadTaskBundle] Started by user: ${userID}`);

  if (!userID) {
    return res.status(401).json({
      success: false,
      message: "Unauthorized - user not authenticated",
    });
  }

  try {
    const files = req.files as
      | Record<string, Express.Multer.File[]>
      | undefined;

    const dValFile = files?.d_val?.[0];
    const dAllFile = files?.d_all?.[0];
    const fullFile = files?.d_all_full?.[0];
    const taskJsonFile = files?.task_json?.[0];
    const labelsJsonFile = files?.labels_json?.[0];
    const taskNameField = req.body.task_name as string | undefined;
    const taskDescriptionField = req.body.task_description as string | undefined;
    const taskTypeField = req.body.task_type as string | undefined;
    const textColumn = req.body.text_column as string | undefined;
    const labelColumn = (req.body.label_column as string | undefined) || "__evaluation_labels";
    const modelName = req.body.model_name as string | undefined;

    if (
      !dAllFile ||
      !labelsJsonFile ||
      !labelColumn
    ) {
      console.error("[uploadTaskBundle] Missing files:", {
        d_val: !!dValFile,
        d_all: !!dAllFile,
        task_json: !!taskJsonFile,
        task_name: !!taskNameField,
        task_description: !!taskDescriptionField,
        labels_json: !!labelsJsonFile,
        labelColumn: !!labelColumn,
      });
      return res.status(400).json({
        success: false,
        message:
          "Expected d_all, labels_json, and either task_json or task_name + task_description",
      });
    }

    let taskJsonRaw = "";
    let taskInfo: {
      name: string;
      description: string;
      type: Task["type"];
    };
    if (taskJsonFile) {
      console.log("[uploadTaskBundle] Parsing task_json...");
      taskJsonRaw = taskJsonFile.buffer.toString("utf-8");
      try {
        taskInfo = parseTaskJson(taskJsonFile.buffer);
      } catch (error) {
        return res.status(400).json({
          success: false,
          message: `Invalid task details file "${taskJsonFile.originalname}": ${error instanceof Error ? error.message : "Expected task JSON"}`,
        });
      }
      console.log("[uploadTaskBundle] Task Info parsed from file:", taskInfo.name);
    } else {
      const name = String(taskNameField ?? "").trim();
      const description = String(taskDescriptionField ?? "").trim();
      if (!name || !description) {
        return res.status(400).json({
          success: false,
          message:
            "Task name and description are required when task_json is not provided.",
        });
      }
      const type: Task["type"] =
        taskTypeField === "Single-class" ? "Single-class" : "Multiclass";
      taskInfo = { name, description, type };
      taskJsonRaw = JSON.stringify(
        { taskname: name, description, type },
        null,
        2,
      );
      console.log("[uploadTaskBundle] Task Info parsed from form fields:", taskInfo.name);
    }

    // Parse Labels JSON
    console.log("[uploadTaskBundle] Parsing labels_json...");
    const labelsJsonRaw = labelsJsonFile.buffer.toString("utf-8");
    let labels: ReturnType<typeof parseLabelsJson>;
    try {
      labels = parseLabelsJson(labelsJsonFile.buffer);
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: `Invalid label set "${labelsJsonFile.originalname}": ${error instanceof Error ? error.message : "Expected labels JSON"}. Select a labels.json file or download the label template.`,
      });
    }
    const batchSize = Number(req.body.evaluation_batch_size ?? 10);
    const targetPerLabel = Number(req.body.evaluation_target ?? 20);
    const guideSize = Number(req.body.coverage_n ?? DEFAULT_COVERAGE_SAMPLES);
    if (!Number.isInteger(guideSize) || guideSize < 1 || guideSize > 1000 ||
        (!dValFile && (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100 || !Number.isInteger(targetPerLabel) || targetPerLabel < 1 || targetPerLabel > 1000))) {
      return res.status(400).json({ success: false, message: "Use a round size of 1–100, a per-label target of 1–1000, and a guide budget of 1–1000." });
    }
    console.log("[uploadTaskBundle] Labels parsed, count:", labels.length);

    // Parse the labeled (val) set fully — it is small. Do NOT materialize the
    // unlabeled (rest/d_all) set: it can be hundreds of thousands of rows and
    // parsing it synchronously freezes the event loop (and the whole UI). We read
    // only its header for validation and estimate its row count from newlines.
    // The client may gzip the (large) unlabeled CSV to speed the upload; decompress
    // here before parsing/writing. `d_all_gzip` is a form field set by the frontend.
    let dAllBuffer = dAllFile.buffer;
    if (String((req.body as any)?.d_all_gzip).toLowerCase() === "true") {
      try {
        dAllBuffer = zlib.gunzipSync(dAllFile.buffer);
        console.log(
          `[uploadTaskBundle] Decompressed d_all: ${dAllFile.buffer.length} -> ${dAllBuffer.length} bytes`,
        );
      } catch (e) {
        console.error("[uploadTaskBundle] gunzip failed:", e);
        return res.status(400).json({
          success: false,
          message: "Uploaded dataset was marked gzip but could not be decompressed.",
        });
      }
    }

    console.log("[uploadTaskBundle] Parsing val CSV + reading rest header...");
    const valRows = (dValFile ? parseCsvBuffer(dValFile.buffer) : []) as Array<
      Record<string, unknown>
    >;
    const restColumns = getCsvColumns(dAllBuffer);
    const restRowCount = countCsvDataRows(dAllBuffer);
    console.log(
      `[uploadTaskBundle] Parsed. Val rows: ${valRows.length}, Rest rows (approx): ${restRowCount}`,
    );

    // Validate Columns
    console.log("[uploadTaskBundle] Validating columns...");
    const valColumns = getColumnsFromRows(valRows);

    if (dValFile && textColumn && !valColumns.includes(textColumn)) {
      return res.status(400).json({
        success: false,
        message: `The labeled CSV has no "${textColumn}" text column. Enter its exact header under Text column name.`,
      });
    }
    if (dValFile && !valColumns.includes(labelColumn)) {
      return res.status(400).json({
        success: false,
        message: `The labeled CSV has no "${labelColumn}" label column. Enter its exact header under Label column name.`,
      });
    }
    if (dValFile) {
      if (valRows.some(row => !String(row[textColumn || "text"] ?? "").trim())) {
        return res.status(400).json({ success: false, message: "D_val requires nonempty text on every row so held-out records can be excluded from D_all." });
      }
      const resolve = configuredLabelResolver(labels.map(label => label.name));
      let changed = false;
      for (const row of valRows) {
        const parsed = parseEvaluationLabels(row[labelColumn]);
        const canonical = parsed.map(resolve);
        if (!canonical.length || canonical.includes(undefined) ||
            (taskInfo.type === "Single-class" && canonical.length !== 1)) {
          return res.status(400).json({ success: false, message: "D_val must contain at least one valid configured label on every row." });
        }
        if (canonical.some((name, i) => name !== parsed[i])) {
          row[labelColumn] = JSON.stringify(canonical);
          changed = true;
        }
      }
      if (changed) dValFile.buffer = Buffer.from(Papa.unparse(valRows), "utf8");
    }
    if (!restColumns.includes(textColumn || "text")) {
      return res.status(400).json({
        success: false,
        message: `The unlabeled CSV has no "${textColumn}" text column. Enter its exact header under Text column name.`,
      });
    }
    const noteColumn = textColumn || "text";
    if (fullFile && !getCsvColumns(fullFile.buffer).includes(noteColumn)) {
      return res.status(400).json({ success: false, message: `The full dataset has no "${noteColumn}" text column.` });
    }

    let separation: ReturnType<typeof separateDatasets> | undefined;
    let fullSeparation: ReturnType<typeof separateDatasets> | undefined;
    if (dValFile) {
      try {
        separation = separateDatasets(dAllBuffer.toString("utf8"), dValFile.buffer.toString("utf8"), noteColumn, noteColumn, [], true);
        if (fullFile) fullSeparation = separateDatasets(fullFile.buffer.toString("utf8"), dValFile.buffer.toString("utf8"), noteColumn, noteColumn, [], true);
      } catch (error) {
        return res.status(400).json({ success: false, message: error instanceof Error ? error.message : "Could not separate the datasets." });
      }
    }

    // Ensure Directories and Write Files
    console.log("[uploadTaskBundle] Step 5: Saving files to disk...");
    ensureRestDatasetsDir();
    ensureValDatasetsDir();
    ensureUploadsDir();

    const originalFilename = generateUploadFilename(dAllFile.originalname);
    const uploadFilename = separation ? generateUploadFilename(dAllFile.originalname) : originalFilename;
    const valFilename = dValFile ? generateUploadFilename(dValFile.originalname) : undefined;
    const sharedUploadsPath = getUploadsPath(uploadFilename);
    const originalInferenceFile = fullFile ? generateUploadFilename(fullFile.originalname) : undefined;
    const inferenceFilename = fullFile ? (fullSeparation ? generateUploadFilename(fullFile.originalname) : originalInferenceFile!) : uploadFilename;

    console.log(`[uploadTaskBundle] Writing dall file to ${sharedUploadsPath}`);
    if (separation) await fs.writeFile(getUploadsPath(originalFilename), dAllBuffer);
    await fs.writeFile(sharedUploadsPath, separation ? separation.csv : dAllBuffer, "utf-8");
    if (fullFile && originalInferenceFile) {
      await fs.writeFile(getUploadsPath(originalInferenceFile), fullFile.buffer);
      if (fullSeparation) await fs.writeFile(getUploadsPath(inferenceFilename), fullSeparation.csv, "utf-8");
    }
    if (dValFile && valFilename) await fs.writeFile(getValDatasetPath(valFilename), dValFile.buffer);

    // DB: Create Task
    console.log("[uploadTaskBundle] Creating task in MongoDB...");
    const taskDetailsCollection = getCollection<Task>(TASKS_COLLECTION);
    const taskData: Omit<Task, "_id"> = {
      name: taskInfo.name,
      description: taskInfo.description,
      type: taskInfo.type,
      labels,
      taskJsonRaw,
      labelsJsonRaw,
      file: uploadFilename,
      restFile: inferenceFilename,
      valFile: valFilename,
      valFileName: dValFile?.originalname,
      inputFileName: dAllFile.originalname,
      overlapTextColumn: noteColumn,
      ...(originalInferenceFile ? { originalInferenceFile } : {}),
      ...(separation ? { originalFile: originalFilename, datasetSeparation: { removed: separation.removed, missingAll: separation.missingAll, missingVal: separation.missingVal, ...(fullSeparation ? { fullRemoved: fullSeparation.removed, fullMissing: fullSeparation.missingAll } : {}), matchBy: "text" as const } } : {}),
      columns: textColumn ? [textColumn] : ["text"],
      userID: userID,
      labelColumn: labelColumn,
      modelName: modelName ?? "",
      samplingVersion: 2,
      samplingSeed: randomInt(0, 2 ** 32),
      guideBudget: guideSize,
      status: "sampling_pending",
      ...(!dValFile ? { evaluationBuild: { phase: "collecting" as const, batchSize, targetPerLabel, guideSize, round: 0 } } : {}),
      demoBaseline: createDemoBaseline(valRows, textColumn ?? "text", labelColumn, labels.map((label) => label.name)),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const insertResult = await taskDetailsCollection.insertOne(taskData);
    const taskId = insertResult.insertedId.toString();
    console.log("[uploadTaskBundle] Task created with ID:", taskId);

    if (dValFile) void generateGuideBatch({ ...taskData, _id: taskId }).then((count) => {
      if (!count) throw new Error("No D_guide records remain after excluding D_val.");
      return taskDetailsCollection.updateOne({ _id: insertResult.insertedId, userID }, { $set: { status: "ready" } });
    }).catch((error) => taskDetailsCollection.updateOne({ _id: insertResult.insertedId, userID }, { $set: { status: "sampling_error", samplingError: String(error) } }));

    console.log("[uploadTaskBundle] Bundle upload completed successfully.");
    return res.status(200).json({
      success: true,
      message: "Task created successfully. Sampling has been queued.",
      taskId,
      fileName: uploadFilename,
      restFileName: inferenceFilename,
      valFileName: valFilename,
      valSummary: {
        rows: valRows.length,
        columns: valColumns,
      },
      restSummary: {
        rows: restRowCount,
        columns: restColumns,
      },
      task: {
        _id: taskId,
        ...taskData,
      },
    });
  } catch (error: any) {
    console.error("[uploadTaskBundle] Unexpected error:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to upload bundle",
    });
  }
}

// Helper function to read and parse CSV
async function readCsvFile(filePath: string): Promise<any[]> {
  try {
    const fileContent = await fs.readFile(filePath, "utf-8");

    const parseResult = Papa.parse(fileContent, {
      header: true,
      skipEmptyLines: true,
      dynamicTyping: false, // Keep all values as strings
    });

    if (parseResult.errors.length > 0) {
      console.warn("CSV parsing warnings:", parseResult.errors);
    }

    return parseResult.data;
  } catch (error) {
    console.error("Error reading CSV file:", error);
    return [];
  }
}

export async function getCsvData(req: AuthRequest, res: Response) {
  try {
    const userID = req.user?.userId;

    if (!userID) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - user not authenticated",
      });
    }

    const { fileName } = req.params;
    const valFileName =
      typeof req.query.valFile === "string" ? req.query.valFile : fileName;

    if (!fileName) {
      return res.status(400).json({
        success: false,
        message: "Invalid - file name required",
      });
    }

    const response = {
      file: [] as any[],
      val_file: [] as any[],
      rest_file: [] as any[],
      guide_file: [] as any[],
      headers: [] as string[],
    };

    // Read all files using PapaParse
    const mainFile = fileExists(fileName);
    const valFile = valFileExists(valFileName);
    const restFile = restFileExists(fileName);
    const guideFile = guideFileExists(fileName);

    if (mainFile.exists) {
      response.file = await readCsvFile(mainFile.path);
      if (response.file.length > 0) {
        response.headers = Object.keys(response.file[0]);
      }
    }

    if (valFile.exists) {
      response.val_file = await readCsvFile(valFile.path);
      // If we only have val data, use its headers
      if (response.headers.length === 0 && response.val_file.length > 0) {
        response.headers = Object.keys(response.val_file[0]);
      }
    }

    if (restFile.exists) {
      response.rest_file = await readCsvFile(restFile.path);
      if (response.file.length === 0 && response.rest_file.length > 0) {
        response.file = response.rest_file;
        response.headers = Object.keys(response.rest_file[0]);
      }
    }

    if (guideFile.exists) {
      response.guide_file = await readCsvFile(guideFile.path);
      if (response.file.length === 0 && response.rest_file.length > 0) {
        response.file = response.rest_file;
        response.headers = Object.keys(response.rest_file[0]);
      }
    }

    if (response.file.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No files found",
      });
    }

    return res.status(200).json({
      success: true,
      data: response.file,
      val_data: response.val_file,
      rest_data: response.rest_file,
      guide_data: response.guide_file,
      headers: response.headers,
      fileName: fileName,
    });
  } catch (error: any) {
    console.error("Error retrieving file:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to retrieve file",
      error: error,
    });
  }
}

export async function checkValFileExists(req: AuthRequest, res: Response) {
  try {
    const { fileName } = req.params;
    if (!fileName) {
      return res.status(400).json({
        success: false,
        message: "File name is required",
      });
    }

    const check = valFileExists(fileName);

    return res.status(200).json({
      success: true,
      exists: check.exists,
    });
  } catch (error: any) {
    console.error("Error checking validation file existence:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Internal server error",
    });
  }
}

async function deleteFileIfPresent(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export async function renameTask(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  if (!userID) return res.status(401).json({ message: "Unauthorized" });
  const { taskId } = req.params;
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!ObjectId.isValid(taskId) || !name || name.length > 200) return res.status(400).json({ message: "Enter a task name of 1 to 200 characters." });
  try {
    const result = await getCollection<Task>(TASKS_COLLECTION).updateOne({ _id: new ObjectId(taskId) as any, userID }, { $set: { name } });
    if (!result.matchedCount) return res.status(404).json({ message: "Task not found." });
    return res.json({ success: true, name });
  } catch {
    return res.status(500).json({ message: "Could not rename task." });
  }
}

export async function deleteTask(req: AuthRequest, res: Response) {
  try {
    const userID = req.user?.userId;
    const { taskId } = req.params;

    if (!userID) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized - user not authenticated",
      });
    }

    if (!taskId) {
      return res.status(400).json({
        success: false,
        message: "Task ID is required",
      });
    }

    if (!ObjectId.isValid(taskId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid task ID format",
      });
    }

    const taskDetailsCollection = getCollection<Task>(TASKS_COLLECTION);
    const annotationCollection = getCollection<AnnotationItem>(
      ANNOTATION_COLLECTION,
    );
    const taskObjectId = new ObjectId(taskId);

    const task = await taskDetailsCollection.findOne({
      _id: taskObjectId as any,
      userID,
    });

    if (!task) {
      return res.status(404).json({
        success: false,
        message: "Task not found or you don't have permission to delete it",
      });
    }

    const candidateFilenames = new Set<string>();
    if (task.file) candidateFilenames.add(task.file);
    if (task.originalFile) candidateFilenames.add(task.originalFile);
    if (task.originalInferenceFile) candidateFilenames.add(task.originalInferenceFile);
    if (task.restFile) candidateFilenames.add(task.restFile);
    if (task.valFile) candidateFilenames.add(task.valFile);

    const candidatePaths = new Set<string>();
    if (task.evaluationBuild) candidatePaths.add(getUploadsPath(`.evaluation-${taskId}.npz`));
    for (const filename of candidateFilenames) {
      candidatePaths.add(fileExists(filename).path);
      candidatePaths.add(restFileExists(filename).path);
      candidatePaths.add(valFileExists(filename).path);
      candidatePaths.add(guideFileExists(filename).path);
    }

    const deletedFiles: string[] = [];
    for (const filePath of candidatePaths) {
      const deleted = await deleteFileIfPresent(filePath);
      if (deleted) {
        deletedFiles.push(filePath);
      }
    }

    const [annotationDeleteResult, taskDeleteResult] = await Promise.all([
      annotationCollection.deleteMany({ taskId, createdBy: userID }),
      taskDetailsCollection.deleteOne({ _id: taskObjectId as any, userID }),
    ]);

    await getCollection("EvaluationRounds").deleteMany({ taskId });
    if (taskDeleteResult.deletedCount === 0) {
      return res.status(500).json({
        success: false,
        message: "Failed to delete task record",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Task deleted successfully",
      deletedTaskId: taskId,
      deletedFilesCount: deletedFiles.length,
      deletedAnnotationsCount: annotationDeleteResult.deletedCount,
    });
  } catch (error: any) {
    console.error("Error deleting task:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to delete task",
    });
  }
}

export async function downloadAnnotationOutput(req: AuthRequest, res: Response) {
  const userId = req.user?.userId;
  if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });

  const filename = req.params.filename;
  if (!filename) return res.status(400).json({ success: false, message: "filename is required" });

  try {
    const safeName = path.basename(filename);
    const escapedName = safeName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const storedPathPattern = new RegExp(`(?:^|[\\\\/])${escapedName}$`);
    const taskCollection = getCollection<Task>(TASKS_COLLECTION);
    const task = await taskCollection.findOne({
      userID: userId,
      $or: [
        { finalInferenceFile: storedPathPattern },
        { outputFile: storedPathPattern },
      ],
    });
    if (!task) return res.status(404).json({ success: false, message: "Output file not found" });
    const filePath = getAnnotationOutputPath(safeName);
    const download = task.finalInferenceFile && path.basename(task.finalInferenceFile) === safeName
      ? await taskSeparatedFile(task, filePath) : filePath;
    return res.download(download, safeName);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message || "Failed to download" });
  }
}

export async function uploadAnnotationOutput(req: AuthRequest, res: Response) {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, message: "Unauthorized - user not authenticated" });
  }

  if (!req.file) {
    return res.status(400).json({ success: false, message: "No file provided" });
  }
  const taskId = String(req.body.taskId ?? "");
  if (!ObjectId.isValid(taskId)) {
    return res.status(400).json({ success: false, message: "Valid taskId is required" });
  }

  try {
    const taskCollection = getCollection<Task>(TASKS_COLLECTION);
    const task = await taskCollection.findOne({ _id: new ObjectId(taskId) as any, userID: userId });
    if (!task) return res.status(404).json({ success: false, message: "Task not found" });

    ensureAnnotationOutputsDir();
    const filename = `${annotationOutputPrefix(userId, taskId)}${generateUploadFilename(req.file.originalname)}`;
    const outputPath = getAnnotationOutputPath(filename);
    await fs.writeFile(outputPath, req.file.buffer);
    return res.status(200).json({ success: true, filePath: filename });
  } catch (error: any) {
    console.error("Error saving annotation output:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to save annotation output" });
  }
}

export async function createAutoLabelTask(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  if (!userID) {
    return res.status(401).json({ success: false, message: "Unauthorized - user not authenticated" });
  }

  try {
    const body = req.body as CreateAutoLabelTaskRequest;
    const safeOutputFile = path.basename(body.outputFile);
    if (!safeOutputFile.startsWith(annotationOutputOwnerPrefix(userID))) {
      return res.status(400).json({ success: false, message: "Output file does not belong to this user" });
    }
    const taskData: Omit<Task, "_id"> = {
      name: body.name,
      description: body.description,
      type: body.type,
      labels: body.labels,
      codebook: body.codebook,
      columns: body.columns,
      file: body.file,
      outputFile: safeOutputFile,
      inputFileName: body.inputFileName,
      modelName: body.modelName,
      labelColumn: body.labelColumn,
      taskJsonRaw: body.taskJsonRaw,
      labelsJsonRaw: body.labelsJsonRaw,
      userID,
      status: "auto_label_complete",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const collection = getCollection<Task>(TASKS_COLLECTION);
    const result = await collection.insertOne(taskData);
    return res.status(201).json({ success: true, taskId: result.insertedId.toString() });
  } catch (error: any) {
    console.error("Error creating auto-label task:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to create auto-label task" });
  }
}

export async function startAutoLabelJob(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  if (!userID) return res.status(401).json({ success: false, message: "Unauthorized" });

  try {
    const body = req.body as StartAutoLabelJobRequest;
    const taskData: Omit<Task, "_id"> = {
      name: body.name,
      description: body.description,
      type: body.type,
      labels: body.labels,
      codebook: body.codebook,
      columns: [],
      file: body.filePath,
      inputFileName: body.inputFileName,
      modelName: body.modelName,
      labelColumn: body.textColumn,
      taskJsonRaw: body.taskJsonRaw,
      labelsJsonRaw: body.labelsJsonRaw,
      userID,
      status: "auto_labeling",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const collection = getCollection<Task>(TASKS_COLLECTION);
    const result = await collection.insertOne(taskData);
    const taskId = result.insertedId.toString();

    const userInput = Array.isArray(body.codebook) ? body.codebook.join("\n") : "";
    await axios.post(
      `${ML_BASE_URL}/inference/auto-label`,
      {
        file_path: body.filePath,
        text_column: body.textColumn,
        labels: body.labels,
        task_definition: body.description,
        model_name: body.modelName,
        user_input: userInput || null,
        task_type: body.type,
        job_id: taskId,
      },
      { timeout: 3_600_000 },
    ).catch(async (error) => {
      await collection.deleteOne({ _id: result.insertedId as any, userID, status: "auto_labeling" });
      throw error;
    });

    return res.status(201).json({ success: true, taskId });
  } catch (error: any) {
    console.error("[startAutoLabelJob] Error:", error);
    return res.status(500).json({ success: false, message: error.message || "Failed to start auto-label job" });
  }
}

// Final step of codebook development: run inference over the task's full
// unlabeled dataset (d_all / restFile) using the latest codebook as the prompt,
// extracting a label for every row. Runs on the EXISTING task (no new task
// record, no status change); the client polls the shared auto-label progress
// endpoint (keyed by taskId) for completion and the labeled rows.
export async function startFinalInference(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  if (!userID) return res.status(401).json({ success: false, message: "Unauthorized" });

  const { taskId, codebook } = req.body as { taskId?: string; codebook?: string[] };
  if (!taskId) return res.status(400).json({ success: false, message: "taskId is required" });

  try {
    const collection = getCollection<Task>(TASKS_COLLECTION);
    let taskQueryId: ObjectId | string = taskId;
    if (ObjectId.isValid(taskId)) taskQueryId = new ObjectId(taskId);
    const task = await collection.findOne({ _id: taskQueryId as any, userID });

    if (!task) return res.status(404).json({ success: false, message: "Task not found" });
    if (!task.restFile) {
      return res.status(400).json({
        success: false,
        message: "Task has no unlabeled dataset (d_all) to run inference on",
      });
    }

    // Existing tasks may predate validation separation. Use a filtered view for inference.
    const inferencePath = await taskSeparatedFile(task, getUploadsPath(path.basename(task.restFile)));
    const inferenceFilename = path.basename(inferencePath);
    const finalCodebook = Array.isArray(codebook) ? codebook : task.codebook ?? [];
    const userInput = finalCodebook.join("\n") || null;
    const textColumn = task.columns?.[0] || "text";
    const runId = randomUUID();
    const claim = await collection.updateOne(
      { _id: task._id as any, userID, finalInferenceStatus: { $ne: "running" } },
      {
        $set: { finalInferenceStatus: "running", finalInferenceRunId: runId, updatedAt: new Date().toISOString() },
        $unset: { finalInferenceFile: "" },
      },
    );
    if (!claim.modifiedCount) {
      return res.status(409).json({ success: false, message: "Full-dataset inference is already running" });
    }

    // Wait for Python to accept the job before exposing Cancel.
    await axios.post(
        `${ML_BASE_URL}/inference/auto-label`,
        {
          file_path: inferenceFilename,
          text_column: textColumn,
          labels: task.labels,
          task_definition: task.description,
          model_name: task.modelName,
          user_input: userInput,
          task_type: task.type,
          job_id: taskId,
          run_id: runId,
        },
        { timeout: 3_600_000 },
      ).then(() => { void watchFinalInference(taskId, userID, runId); })
      .catch(async (error: Error) => {
        await collection.updateOne(
          { _id: task._id as any, userID, finalInferenceRunId: runId, finalInferenceStatus: "running" },
          { $set: { finalInferenceStatus: "error", updatedAt: new Date().toISOString() } },
        );
        throw error;
      });

    return res.status(200).json({ success: true, taskId });
  } catch (error: any) {
    console.error("[startFinalInference] Error:", error);
    return res
      .status(500)
      .json({ success: false, message: error.message || "Failed to start final inference" });
  }
}

export async function cancelFinalInference(req: AuthRequest, res: Response) {
  const userID = req.user?.userId;
  const { taskId } = req.body as { taskId?: string };
  if (!userID) return res.status(401).json({ success: false, message: "Unauthorized" });
  if (!taskId || !ObjectId.isValid(taskId)) return res.status(400).json({ success: false, message: "Valid taskId is required" });

  try {
    const collection = getCollection<Task>(TASKS_COLLECTION);
    const task = await collection.findOne({ _id: new ObjectId(taskId) as any, userID });
    if (!task) return res.status(404).json({ success: false, message: "Task not found" });
    if (task.finalInferenceStatus === "cancelled") return res.json({ success: true });
    if (task.finalInferenceStatus !== "running" || !task.finalInferenceRunId) {
      return res.status(409).json({ success: false, message: "No full-dataset inference is running" });
    }

    await axios.post(`${ML_BASE_URL}/inference/auto-label/cancel/${taskId}`, {}, { timeout: 5_000 });
    const result = await collection.updateOne(
      { _id: task._id as any, userID, finalInferenceRunId: task.finalInferenceRunId, finalInferenceStatus: { $in: ["running", "error"] } },
      { $set: { finalInferenceStatus: "cancelled", updatedAt: new Date().toISOString() }, $unset: { finalInferenceFile: "" } },
    );
    if (!result.modifiedCount) {
      return res.status(409).json({ success: false, message: "Inference finished before cancellation" });
    }
    return res.json({ success: true });
  } catch (error: any) {
    return res.status(502).json({ success: false, message: error.message || "Could not cancel full-dataset inference" });
  }
}

async function persistFinalInferenceRows(taskId: string, userID: string, runId: string, rows: Array<Record<string, string>>) {
  const collection = getCollection<Task>(TASKS_COLLECTION);
  const filter = { _id: new ObjectId(taskId) as any, userID, finalInferenceRunId: runId, finalInferenceStatus: "running" as const };
  const savedOutput = async () => (await collection.findOne({
    _id: filter._id, userID, finalInferenceRunId: runId, finalInferenceStatus: "ready",
  }))?.finalInferenceFile;
  const current = await collection.findOne(filter);
  if (!current) return savedOutput();
  if (!rows.length) throw new Error("Final inference returned no records");
  ensureAnnotationOutputsDir();
  const filename = `${annotationOutputPrefix(userID, taskId)}labeled-d-all-${runId}.csv`;
  const destination = getAnnotationOutputPath(filename);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, Papa.unparse(rows), "utf8");
    await fs.rename(temporary, destination);
    const saved = await collection.updateOne(filter, {
      $set: { finalInferenceFile: filename, finalInferenceStatus: "ready", updatedAt: new Date().toISOString() },
    });
    return saved.modifiedCount ? filename : savedOutput();
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

async function watchFinalInference(taskId: string, userID: string, runId: string) {
  const filter = { _id: new ObjectId(taskId) as any, userID, finalInferenceRunId: runId, finalInferenceStatus: "running" as const };
  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    try {
      // Stop watching when this run has been cancelled, replaced, or saved.
      if (!await getCollection<Task>(TASKS_COLLECTION).findOne(filter, { projection: { _id: 1 } })) return;
      const { data } = await axios.get(`${ML_BASE_URL}/inference/auto-label/progress/${taskId}`, { timeout: 10_000 });
      if (data.runId && data.runId !== runId) throw new Error("Inference worker did not accept this run");
      if (!data.done) continue;
      if (data.error) throw new Error(String(data.error));
      await persistFinalInferenceRows(taskId, userID, runId, data.rows ?? []);
      return;
    } catch (error) {
      if (axios.isAxiosError(error)) continue;
      console.error("[startFinalInference] Failed to persist output:", error);
      break;
    }
  }
  await getCollection<Task>(TASKS_COLLECTION).updateOne(
    filter,
    { $set: { finalInferenceStatus: "error", updatedAt: new Date().toISOString() } },
  );
}

export async function getAutoLabelProgress(req: AuthRequest, res: Response) {
  const { taskId } = req.params;
  const userID = req.user?.userId;
  if (!userID) return res.status(401).json({ success: false, message: "Unauthorized" });
  if (!ObjectId.isValid(taskId)) return res.status(400).json({ success: false, message: "Invalid task ID" });
  try {
    const task = await getCollection<Task>(TASKS_COLLECTION).findOne({ _id: new ObjectId(taskId) as any, userID });
    if (!task) return res.status(404).json({ success: false, message: "Task not found" });
    if (task.finalInferenceStatus === "cancelled")
      return res.json({ completed: 0, total: 0, done: true, cancelled: true });
    if (task.finalInferenceStatus === "ready" && task.finalInferenceFile) {
      const filtered = await filteredCompletedProgress(task, { done: true }, task.finalInferenceFile);
      return res.json({ ...filtered, outputFile: task.finalInferenceFile });
    }
    if (task.finalInferenceStatus === "error")
      return res.json({ completed: 0, total: 0, done: true, error: "Full-dataset inference failed. Retry inference." });
    const { data } = await axios.get(
      `${ML_BASE_URL}/inference/auto-label/progress/${taskId}`,
      { timeout: 5_000 },
    );
    // A tab may poll between the Mongo claim and Python accepting the new run.
    // The watcher checks for lost jobs after acceptance (and on server restart).
    if (task.finalInferenceStatus === "running" && (data.missing || (data.runId && data.runId !== task.finalInferenceRunId))) {
      return res.json({ completed: 0, total: 0, done: false });
    }
    if (data.done && !data.error && task.finalInferenceStatus === "running" && task.finalInferenceRunId) {
      const outputFile = await persistFinalInferenceRows(taskId, userID, task.finalInferenceRunId, data.rows ?? []);
      const filtered = outputFile ? await filteredCompletedProgress(task, data, outputFile) : data;
      return res.json({ ...filtered, outputFile });
    }
    return res.json(data);
  } catch {
    return res.json({ completed: 0, total: 0, done: false });
  }
}

async function filteredCompletedProgress(task: Task, data: any, outputFile: string) {
  const separated = await taskSeparatedFile(task, getAnnotationOutputPath(path.basename(outputFile)));
  const csv = await fs.readFile(separated, "utf8");
  const rows = Papa.parse<Record<string, string>>(csv, { header: true, skipEmptyLines: true }).data;
  return { ...data, rows, completed: rows.length, total: rows.length };
}

export async function completeAutoLabel(req: AuthRequest, res: Response) {
  try {
    const userID = req.user?.userId;
    const { taskId } = req.params;
    const { outputFile } = req.body as { outputFile: string };
    if (!userID) return res.status(401).json({ success: false, message: "Unauthorized" });
    if (!ObjectId.isValid(taskId)) return res.status(400).json({ success: false, message: "Invalid task ID" });
    const safeOutputFile = path.basename(outputFile);
    if (!safeOutputFile.startsWith(annotationOutputPrefix(userID, taskId))) {
      return res.status(400).json({ success: false, message: "Output file does not belong to this task" });
    }
    const collection = getCollection<Task>(TASKS_COLLECTION);
    const result = await collection.updateOne(
      { _id: new ObjectId(taskId) as any, userID },
      { $set: { status: "auto_label_complete", outputFile: safeOutputFile, updatedAt: new Date().toISOString() } },
    );
    if (result.matchedCount === 0) return res.status(404).json({ success: false, message: "Task not found" });
    return res.json({ success: true });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

function annotationOutputOwnerPrefix(userID: string) {
  return `${Buffer.from(userID).toString("base64url")}-`;
}

function annotationOutputPrefix(userID: string, taskId: string) {
  return `${annotationOutputOwnerPrefix(userID)}${taskId}-`;
}
