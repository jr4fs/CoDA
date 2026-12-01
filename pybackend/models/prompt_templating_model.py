from pydantic import BaseModel
from typing import Dict
import pathlib

class PromptTemplate(BaseModel):
    task_dict: Dict[str, str] = {
        "annotation": "../prompts/annotation_task_prompt.md",
        "rule_synthesis": "../prompts/rule_synthesis_prompt.md"
    }
    def get_task_system_prompt(self, task_name: str):
        # Persisted task types describe the label scheme of an annotation task.
        key = "annotation" if task_name in {"Single-class", "Multiclass"} else task_name
        if key not in self.task_dict:
            raise ValueError(f"Unknown prompt type: {task_name}")
        prompt_path = pathlib.Path(__file__).resolve().parent / self.task_dict[key]
        system_prompt = prompt_path.read_text(encoding="utf-8")
        if not system_prompt.strip():
            raise ValueError(f"Empty system prompt: {key}")
        return system_prompt
