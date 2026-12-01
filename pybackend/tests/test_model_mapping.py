import os
import unittest
from unittest.mock import patch

from models.ollama_adapter import SELECTABLE_MODEL_KEYS, _build_registry, selectable_model_keys


class ModelMappingTests(unittest.TestCase):
    def test_persisted_task_types_use_the_annotation_prompt(self):
        from models.prompt_templating_model import PromptTemplate
        template = PromptTemplate()
        for name in ["Multiclass", "Single-class"]:
            self.assertEqual(template.get_task_system_prompt(name), template.get_task_system_prompt("annotation"))

    def test_new_tasks_offer_available_qwen_model_on_openrouter(self):
        self.assertEqual(
            selectable_model_keys("openrouter"),
            ["mistral:7b", "gemma3:1b", "qwen3.5:2b", "qwen2.5:72b", "llama3.3:70b"],
        )
        self.assertIn("qwen2.5:32b", SELECTABLE_MODEL_KEYS)
        self.assertIn("qwen:32b", SELECTABLE_MODEL_KEYS)
        self.assertIn("qwen:32b", selectable_model_keys("ollama"))

    def test_new_qwen_selection_preserves_legacy_on_ollama(self):
        with patch.dict(os.environ, {"LLM_PROVIDER": "ollama"}):
            registry = _build_registry()
            self.assertEqual(registry["qwen2.5:32b"].model, "qwen2.5:32b")
            self.assertEqual(registry["qwen2.5:72b"].model, "qwen2.5:72b")
            self.assertEqual(registry["qwen:32b"].model, "qwen:32b")

    def test_new_models_are_local_only(self):
        models = ("gpt-oss:120b", "gpt-oss:20b", "qwen3.8:27b", "gemma4:12b")
        with patch.dict(os.environ, {"LLM_PROVIDER": "ollama"}):
            registry = _build_registry()
            for model in models:
                self.assertIn(model, selectable_model_keys("ollama"))
                self.assertNotIn(model, selectable_model_keys("openrouter"))
                self.assertEqual(registry[model].model, model)

    def test_new_qwen_selection_preserves_legacy_on_openrouter(self):
        with patch.dict(os.environ, {"LLM_PROVIDER": "openrouter", "OPENROUTER_MODEL_MAP": ""}):
            registry = _build_registry()
            self.assertEqual(
                registry["qwen2.5:32b"].model,
                "qwen/qwen2.5-32b-instruct",
            )
            self.assertEqual(registry["qwen2.5:72b"].model, "qwen/qwen-2.5-72b-instruct")
            self.assertEqual(registry["qwen:32b"].model, "qwen/qwen-2.5-72b-instruct")


if __name__ == "__main__":
    unittest.main()
