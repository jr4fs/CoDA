import {
  AutoLabelProgressResponse,
  CreateAutoLabelTaskRequest,
  CreateAutoLabelTaskResponse,
  CreateTaskRequest,
  CreateTaskResponse,
  StartAutoLabelJobRequest,
  StartAutoLabelJobResponse,
  TaskQueryResponse,
  UploadFileResponse,
  UpdateTaskRequest,
  Task,
} from "@common/types/tasks";
import { apiClient } from "../lib/apiClient";
import type { AnalysisRecord, DataAnalysisResponse } from "@common/types/dataAnalysis";

export async function createTask(
  payload: CreateTaskRequest | UpdateTaskRequest,
): Promise<CreateTaskResponse> {
  const { data } = await apiClient.post<CreateTaskResponse>(
    "/api/tasks/createTask",
    payload,
  );
  return data;
}

export async function getUserTasks(): Promise<TaskQueryResponse> {
  const { data } =
    await apiClient.get<TaskQueryResponse>(`/api/tasks/getTasks`);
  return data;
}

export async function renameTask(taskId: string, name: string) {
  await apiClient.patch(`/api/tasks/${encodeURIComponent(taskId)}/name`, { name });
}

export async function getDataAnalysisData(
  taskId: string,
  options: { search?: string; sort?: string; label?: string; page?: number; indicator?: string } = {},
): Promise<DataAnalysisResponse> {
  const { data } = await apiClient.get<DataAnalysisResponse>(
    `/api/tasks/data-analysis/${encodeURIComponent(taskId)}`,
    { params: options },
  );
  return data;
}

export async function getDataAnalysisIdRecords(taskId: string, id: string, indicator?: string): Promise<AnalysisRecord[]> {
  const { data } = await apiClient.get<{ success: boolean; records: AnalysisRecord[] }>(
    `/api/tasks/data-analysis/${encodeURIComponent(taskId)}/id/${encodeURIComponent(id)}`,
    { params: { indicator } },
  );
  return data.records;
}

export async function saveTaskCodebook(taskId: string, codebook: string[], batchNumber?: number) {
  const { data } = await apiClient.post<{ success: boolean; message?: string }>(
    "/api/tasks/saveCodebook",
    { taskId, codebook, batchNumber },
  );
  return data;
}

export async function exportCodebookSnapshot(
  taskId: string,
  codebook: string[],
  lastPrompt: string,
) {
  const { data } = await apiClient.post<{ success: boolean; message?: string }>(
    "/api/tasks/exportCodebook",
    { taskId, codebook, lastPrompt },
  );
  return data;
}

export async function uploadFile(file: File): Promise<UploadFileResponse> {
  const formData = new FormData();
  formData.append("file", file);
  const { data } = await apiClient.post<UploadFileResponse>(
    "/api/tasks/upload",
    formData,
    {
      headers: {
        "Content-Type": "multipart/form-data",
      },
    },
  );
  console.log(data);
  return data;
}

export async function createDashboardTask(params: {
  secondIndicator?: { labelColumn: string; labels: File };
  dataset: File; labels: File; taskFile?: File; taskName?: string; taskDescription?: string;
  taskType: "Multiclass" | "Single-class"; textColumn: string; labelColumn: string;
  onProgress?: (percent: number) => void;
}): Promise<{ success: boolean; message?: string; taskId?: string; task?: Task }> {
  const form = new FormData();
  form.append("dataset", params.dataset);
  if (params.secondIndicator) {
    form.append("second_label_column", params.secondIndicator.labelColumn);
    form.append("second_labels_json", params.secondIndicator.labels);
  }
  form.append("labels_json", params.labels);
  if (params.taskFile) form.append("task_json", params.taskFile);
  if (params.taskName) form.append("task_name", params.taskName);
  if (params.taskDescription) form.append("task_description", params.taskDescription);
  form.append("task_type", params.taskType);
  form.append("text_column", params.textColumn);
  form.append("label_column", params.labelColumn);
  const { data } = await apiClient.post("/api/tasks/create-dashboard", form, {
    headers: { "Content-Type": "multipart/form-data" },
    onUploadProgress: (event) => { if (event.total) params.onProgress?.(Math.round(event.loaded / event.total * 100)); },
  });
  return data;
}

export async function uploadTaskBundle(params: {
  dValFile?: File;
  dAllFile: File;
  taskJsonFile?: File;
  taskName?: string;
  taskDescription?: string;
  taskType?: "Multiclass" | "Single-class";
  labelsJsonFile: File;
  textColumn: string;
  labelColumn?: string;
  modelName: string;
  coverageN?: number;
  useRepresentativeSampling?: boolean;
  evaluationBatchSize?: number;
  evaluationTarget?: number;
  onProgress?: (percent: number) => void;
}): Promise<{
  success: boolean;
  message?: string;
  taskId?: string;
  fileName?: string;
  restFileName?: string;
  valFileName?: string;
  valSummary?: {
    rows: number;
    columns: string[];
  };
  restSummary?: {
    rows: number;
    columns: string[];
  };
  task?: Task;
}> {
  const formData = new FormData();
  if (params.dValFile) formData.append("d_val", params.dValFile);
  formData.append("evaluation_batch_size", String(params.evaluationBatchSize ?? 10));
  formData.append("evaluation_target", String(params.evaluationTarget ?? 20));

  // Gzip the large unlabeled CSV in the browser to cut upload time (text CSVs
  // compress ~5-10x). The server decompresses when d_all_gzip=true. Falls back to
  // the raw file if the browser lacks CompressionStream.
  let dAllPart: Blob = params.dAllFile;
  let dAllGzip = false;
  if (typeof CompressionStream !== "undefined") {
    try {
      const compressed = params.dAllFile.stream().pipeThrough(new CompressionStream("gzip"));
      dAllPart = await new Response(compressed).blob();
      dAllGzip = true;
    } catch {
      dAllPart = params.dAllFile;
      dAllGzip = false;
    }
  }
  // Keep the original .csv filename so the server derives the stored name correctly.
  formData.append("d_all", dAllPart, params.dAllFile.name);
  formData.append("d_all_gzip", String(dAllGzip));

  if (params.taskJsonFile) {
    formData.append("task_json", params.taskJsonFile);
  }
  if (params.taskName) {
    formData.append("task_name", params.taskName);
  }
  if (params.taskDescription) {
    formData.append("task_description", params.taskDescription);
  }
  if (params.taskType) {
    formData.append("task_type", params.taskType);
  }
  formData.append("labels_json", params.labelsJsonFile);
  formData.append("text_column", String(params.textColumn));
  if (params.labelColumn) formData.append("label_column", params.labelColumn);
  formData.append("model_name", String(params.modelName));
  formData.append(
    "coverage_n",
    String(
      params.coverageN ??
        (Number(import.meta.env.VITE_DEFAULT_COVERAGE_SAMPLES) || 15),
    ),
  );
  formData.append(
    "use_representative_sampling",
    String(params.useRepresentativeSampling ?? true),
  );

  const { data } = await apiClient.post("/api/tasks/create", formData, {
    headers: {
      "Content-Type": "multipart/form-data",
    },
    onUploadProgress: (event) => {
      if (params.onProgress && event.total) {
        params.onProgress(Math.round((event.loaded / event.total) * 100));
      }
    },
  });
  return data;
}

export async function getTaskById(taskId: string) {
  const { data } = await apiClient.get(`/api/tasks/getTask/${taskId}`);
  return data;
}

export async function downloadTaskDataset(taskId: string, kind: "d_val" | "d_all"): Promise<Blob> {
  const response = await apiClient.get(`/api/tasks/${encodeURIComponent(taskId)}/dataset/${kind}`, { responseType: "blob" });
  return response.data as Blob;
}

export async function nextGuideRound(taskId: string): Promise<{ success: boolean; count: number }> {
  const { data } = await apiClient.post(`/api/tasks/${taskId}/guide/next`);
  return data;
}

export async function getCsvData(fileName: string, valFileName?: string) {
  const valQuery = valFileName
    ? `?valFile=${encodeURIComponent(valFileName)}`
    : "";
  const { data } = await apiClient.get(
    `/api/tasks/csv/${encodeURIComponent(fileName)}${valQuery}`,
  );
  return data;
}

export async function checkValFileExists(fileName: string): Promise<boolean> {
  const { data } = await apiClient.get<{ success: boolean; exists: boolean }>(
    `/api/tasks/checkValFile/${encodeURIComponent(fileName)}`,
  );
  return data.exists;
}

export async function downloadAnnotationOutputFile(filename: string): Promise<Blob> {
  const response = await apiClient.get(
    `/api/tasks/download-output/${encodeURIComponent(filename)}`,
    { responseType: "blob" },
  );
  return response.data as Blob;
}

export async function uploadOutputFile(file: File, taskId: string): Promise<UploadFileResponse> {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("taskId", taskId);
  const { data } = await apiClient.post<UploadFileResponse>(
    "/api/tasks/upload-output",
    formData,
    { headers: { "Content-Type": "multipart/form-data" } },
  );
  return data;
}

export async function createAutoLabelTask(
  payload: CreateAutoLabelTaskRequest,
): Promise<CreateAutoLabelTaskResponse> {
  const { data } = await apiClient.post<CreateAutoLabelTaskResponse>(
    "/api/tasks/createAutoLabelTask",
    payload,
  );
  return data;
}

export async function startAutoLabelJob(
  payload: StartAutoLabelJobRequest,
): Promise<StartAutoLabelJobResponse> {
  const { data } = await apiClient.post<StartAutoLabelJobResponse>(
    "/api/tasks/auto-label",
    payload,
  );
  return data;
}

export async function getAutoLabelProgress(
  taskId: string,
): Promise<AutoLabelProgressResponse> {
  const { data } = await apiClient.get<AutoLabelProgressResponse>(
    `/api/tasks/auto-label/progress/${taskId}`,
    { timeout: 5_000 },
  );
  return data;
}

// Run inference over the task's full unlabeled dataset (d_all) with the latest
// codebook. Poll getAutoLabelProgress(taskId) for completion + labeled rows.
export async function startFinalInference(
  taskId: string,
  codebook: string[],
): Promise<{ success: boolean; taskId?: string; message?: string }> {
  const { data } = await apiClient.post<{
    success: boolean;
    taskId?: string;
    message?: string;
  }>("/api/tasks/final-inference", { taskId, codebook }, { timeout: 60_000 });
  return data;
}

export async function cancelFinalInference(taskId: string): Promise<void> {
  await apiClient.post("/api/tasks/final-inference/cancel", { taskId });
}

// Persist the final-inference output file path so it survives a reload.
export async function saveFinalInferenceResult(
  taskId: string,
  outputFile: string,
): Promise<{ success: boolean; message?: string }> {
  const { data } = await apiClient.post<{ success: boolean; message?: string }>(
    "/api/tasks/final-inference/save",
    { taskId, outputFile },
  );
  return data;
}

// Mark a codebook-development task complete (locks it read-only). Optionally
// persists the generated metrics filenames so the completion popup's download
// buttons still work after a reload.
export async function markCodebookComplete(
  taskId: string,
  metricsFiles?: { sample?: string; batch?: string; metadata?: string },
): Promise<{ success: boolean; message?: string }> {
  const { data } = await apiClient.post<{ success: boolean; message?: string }>(
    "/api/tasks/complete",
    { taskId, metricsFiles },
  );
  return data;
}

export async function continueGuideReview(taskId: string): Promise<{ success: boolean; count: number }> {
  const { data } = await apiClient.post<{ success: boolean; count: number }>(
    `/api/tasks/${encodeURIComponent(taskId)}/guide/next`,
    { continue: true },
  );
  return data;
}

export async function completeAutoLabelTask(
  taskId: string,
  outputFile: string,
): Promise<{ success: boolean }> {
  const { data } = await apiClient.patch<{ success: boolean }>(
    `/api/tasks/auto-label/complete/${taskId}`,
    { outputFile },
  );
  return data;
}

export async function deleteTaskById(taskId: string): Promise<{
  success: boolean;
  message?: string;
  deletedTaskId?: string;
  deletedFilesCount?: number;
  deletedAnnotationsCount?: number;
}> {
  const { data } = await apiClient.delete(`/api/tasks/delete/${taskId}`);
  return data;
}
