import asyncio
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock

from services.chat.validation_checkpoint import predict_validation_rows


class ValidationCheckpointTests(unittest.IsolatedAsyncioTestCase):
    async def test_resume_after_worker_failure_and_isolate_changed_inputs(self):
        samples = ["first", "second", "last"]
        with tempfile.TemporaryDirectory() as directory:
            async def run(infer, fingerprint="same"):
                progress = []
                result = await predict_validation_rows(samples, infer, lambda: None, progress.append,
                                                       directory=directory, fingerprint=fingerprint)
                return result, progress

            with self.assertRaises(TimeoutError):
                await run(AsyncMock(side_effect=[["A"], TimeoutError()]))
            retry = AsyncMock(side_effect=[["B"], ["C"]])
            self.assertEqual(await run(retry), ([["A"], ["B"], ["C"]], [1, 2, 3]))
            self.assertEqual([call.args[0] for call in retry.await_args_list], ["second", "last"])
            self.assertEqual((await run(AsyncMock(side_effect=AssertionError())))[1], [3])
            changed = AsyncMock(return_value=["D"])
            self.assertEqual((await run(changed, "different codebook"))[1], [0, 1, 2, 3])
            self.assertEqual(changed.await_count, 3)

    async def test_cancel_during_last_prediction_preserves_only_completed_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            check = Mock(side_effect=[None, None, None, asyncio.CancelledError()])
            options = dict(directory=directory, fingerprint="test")
            with self.assertRaises(asyncio.CancelledError):
                await predict_validation_rows([1, 2], AsyncMock(return_value=["old"]), check, Mock(), **options)
            result = await predict_validation_rows([1, 2], AsyncMock(return_value=["new"]), Mock(), Mock(), **options)
            self.assertEqual(result, [["old"], ["new"]])
