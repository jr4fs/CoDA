import { useState } from "react";
import { ActionIcon, Button, Center, Divider, Group, Modal, Paper, Stack, Text, Textarea, Tooltip } from "@mantine/core";
import { IconBook, IconDownload, IconEdit, IconInfoCircle, IconPlus, IconTrash } from "@tabler/icons-react";

interface CodebookPanelProps {
  isLight: boolean;
  mutedColor: string;
  surface: string;
  panelBg: string;
  borderColor: string;
  codebook: string[];
  stagedRules: string[];
  stagedRulesDeletion: string[];
  newRule: string;
  readOnly?: boolean;
  onNewRuleChange: (value: string) => void;
  onAddRule: () => void;
  onExport: () => void;
  onEditRule: (rule: string) => void;
  onToggleDeleteRule: (rule: string) => void;
  onRemoveStagedRule: (index: number) => void;
}

export function CodebookPanel({
  isLight,
  mutedColor,
  surface,
  panelBg,
  borderColor,
  codebook,
  stagedRules,
  stagedRulesDeletion,
  newRule,
  readOnly,
  onNewRuleChange,
  onAddRule,
  onExport,
  onEditRule,
  onToggleDeleteRule,
  onRemoveStagedRule,
}: CodebookPanelProps) {
  const [adding, setAdding] = useState(false);
  return (
    <Paper radius="lg" h="100%" mah="85dvh" mih={0} bg={panelBg} style={{ display: "flex", flexDirection: "column" }}>
      <div style={{ display: "flex", flexDirection: "column", minHeight: 0, flex: 1, gap: 10, padding: 12 }}>
        <Group justify="space-between">
          <Group gap="xs">
            <IconBook color="var(--app-text)" />
            <Text size="md" fw={700} c={isLight ? "#0f1418" : "white"}>
              Live Codebook
            </Text>
          </Group>
          <Group gap="xs">
            <Button size="xs" radius="xl" leftSection={<IconPlus size={14} />}
              disabled={readOnly} title={readOnly ? "Continue review to add a guideline" : undefined}
              onClick={() => setAdding(true)}>
              Add guideline
            </Button>
            <Button
              variant="filled"
              color="blue"
              size="xs"
              radius="xl"
              onClick={onExport}
              leftSection={<IconDownload size={14} />}
              disabled={codebook.length === 0}
            >
              Export
            </Button>
            <Tooltip label="These rules guide the AI for future batches">
              <IconInfoCircle size={18} color="gray" />
            </Tooltip>
          </Group>
        </Group>

        <Divider color={borderColor} />

        <Stack gap="sm" role="region" aria-label="Codebook rules" tabIndex={0} style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto" }}>
          {codebook.length === 0 && stagedRules.length === 0 ? (
            <Center h={200}>
              <Text c={mutedColor} size="sm" ta="center">
                No rules generated yet.
                <br />
                Complete a batch to see AI synthesis.
              </Text>
            </Center>
          ) : (
            <>
              {codebook.map((rule, idx) => (
                <Paper
                  key={idx}
                  p="sm"
                  bg={surface}
                  radius="sm"
                  style={{
                    border: `1px solid ${stagedRulesDeletion.includes(rule) ? "crimson" : borderColor}`,
                    opacity: stagedRulesDeletion.includes(rule) ? 0.5 : 1,
                  }}
                >
                  <Group align="flex-start" wrap="nowrap">
                    <Text
                      size="sm"
                      style={{ textDecoration: stagedRulesDeletion.includes(rule) ? "line-through" : "none" }}
                    >
                      {rule}
                    </Text>
                    {!readOnly && (
                      <>
                        <ActionIcon size="sm" color="green" variant="subtle" onClick={() => onEditRule(rule)}>
                          <IconEdit size={14} />
                        </ActionIcon>
                        <ActionIcon
                          size="sm"
                          color="red"
                          variant="subtle"
                          onClick={() => onToggleDeleteRule(rule)}
                        >
                          <IconTrash size={14} />
                        </ActionIcon>
                      </>
                    )}
                  </Group>
                </Paper>
              ))}

              {stagedRules.length > 0 && (
                <>
                  <Text size="xs" fw={700} c="orange" tt="uppercase">
                    Pending (added on batch commit)
                  </Text>
                  {stagedRules.map((rule, idx) => (
                    <Paper
                      key={`staged-${idx}`}
                      p="sm"
                      radius="sm"
                      style={{ border: "1px dashed orange", opacity: 0.8 }}
                    >
                      <Group align="flex-start" wrap="nowrap">
                        <Text size="sm" style={{ flex: 1 }}>
                          {rule}
                        </Text>
                        <ActionIcon
                          size="sm"
                          color="red"
                          variant="subtle"
                          onClick={() => onRemoveStagedRule(idx)}
                        >
                          <IconTrash size={14} />
                        </ActionIcon>
                      </Group>
                    </Paper>
                  ))}
                </>
              )}
            </>
          )}
        </Stack>

        <Modal opened={adding && !readOnly} onClose={() => setAdding(false)} title="Add guideline" centered>
          <Stack>
            <Textarea label="Guideline" data-autofocus value={newRule}
              onChange={(event) => onNewRuleChange(event.currentTarget.value)} />
            <Button disabled={!newRule.trim()} onClick={() => { onAddRule(); setAdding(false); }}>
              Add to pending guidelines
            </Button>
          </Stack>
        </Modal>
      </div>
    </Paper>
  );
}
