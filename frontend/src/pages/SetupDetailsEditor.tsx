import { useState } from "react";
import { Button, Checkbox, Group, Modal, Paper, Select, Stack, Textarea, TextInput } from "@mantine/core";

type LabelFields = { name: string; description: string; keywords: string; guidelines: string; requiresEvidence: boolean };
const emptyLabel = (): LabelFields => ({ name: "", description: "", keywords: "", guidelines: "", requiresEvidence: true });
const lines = (text: string) => text.split("\n").map(value => value.trim()).filter(Boolean);

export function taskFile(taskname: string, description: string, type = "Multiclass") {
  return jsonFile("task.json", { taskname, description, ...(type === "Single-class" && { type }) });
}

function jsonFile(name: string, data: unknown) {
  return new File([JSON.stringify(data, null, 2)], name, { type: "application/json" });
}

export type SetupDraft = { name: string; description: string; type: string; labels: LabelFields[] };
export function SetupDetailsEditor({ task, initial, close, save }: {
  task: boolean; initial?: SetupDraft; close: () => void; save: (file: File, draft: SetupDraft) => void;
}) {
  const [draft, setDraft] = useState<SetupDraft>(() => initial ?? { name: "", description: "", type: "Multiclass", labels: [emptyLabel()] });
  const names = draft.labels.map(label => label.name.trim());
  const duplicate = new Set(names).size !== names.length;
  const valid = task ? draft.name.trim() && draft.description.trim() : !duplicate && draft.labels.every(label => label.name.trim() && label.description.trim());
  function changeLabel(index: number, patch: Partial<LabelFields>) {
    setDraft({ ...draft, labels: draft.labels.map((label, i) => i === index ? { ...label, ...patch } : label) });
  }
  function submit() {
    const file = task ? taskFile(draft.name.trim(), draft.description.trim(), draft.type) : jsonFile("labels.json", {
      labels: draft.labels.map(label => ({
        name: label.name.trim(), description: label.description.trim(), keywords: lines(label.keywords),
        guidelines: lines(label.guidelines), ...(!label.requiresEvidence && { requiresEvidence: false }),
      })),
    });
    save(file, draft);
  }
  return <Modal opened onClose={close} title={task ? "Task details" : "Label details"} centered size="lg">
    <Stack>
      {task ? <>
        <TextInput required label="Task Name" value={draft.name} onChange={e => setDraft({ ...draft, name: e.currentTarget.value })} />
        <Textarea required label="Description" minRows={3} value={draft.description} onChange={e => setDraft({ ...draft, description: e.currentTarget.value })} />
        <Select label="Labels per record" value={draft.type} data={[{ value: "Multiclass", label: "One or more labels" }, { value: "Single-class", label: "Exactly one label" }]} onChange={type => setDraft({ ...draft, type: type ?? "Multiclass" })} />
      </> : <>
        {draft.labels.map((label, i) => <Paper key={i} withBorder p="md"><Stack gap="xs">
          <TextInput required label="Label name" value={label.name} error={names[i] && names.indexOf(names[i]) !== i ? "Use a unique label name." : undefined} onChange={e => changeLabel(i, { name: e.currentTarget.value })} />
          <Textarea required label="Description" value={label.description} onChange={e => changeLabel(i, { description: e.currentTarget.value })} />
          <Textarea label="Keywords" description="One keyword or phrase per line." value={label.keywords} onChange={e => changeLabel(i, { keywords: e.currentTarget.value })} />
          <Textarea label="Guidelines" description="One guideline per line." value={label.guidelines} onChange={e => changeLabel(i, { guidelines: e.currentTarget.value })} />
          <Checkbox label="Requires evidence" checked={label.requiresEvidence} onChange={e => changeLabel(i, { requiresEvidence: e.currentTarget.checked })} />
          {draft.labels.length > 1 && <Button variant="subtle" onClick={() => setDraft({ ...draft, labels: draft.labels.filter((_, n) => n !== i) })}>Remove label</Button>}
        </Stack></Paper>)}
        <Button variant="light" onClick={() => setDraft({ ...draft, labels: [...draft.labels, emptyLabel()] })}>Add label</Button>
      </>}
      <Group justify="flex-end"><Button variant="default" onClick={close}>Cancel</Button><Button disabled={!valid} onClick={submit}>Save {task ? "task" : "labels"}</Button></Group>
    </Stack>
  </Modal>;
}
