import hashlib
import json
import sqlite3
from contextlib import closing
from pathlib import Path


async def predict_validation_rows(samples, infer, check_active, progress, *, directory=None, fingerprint=""):
    """Commit each prediction before reporting progress. Only identical inputs may resume."""
    database = ":memory:"
    if directory is not None:
        directory = Path(directory)
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        name = hashlib.sha256(fingerprint.encode()).hexdigest()
        database = directory / f"{name}.sqlite3"

    with closing(sqlite3.connect(database)) as connection:
        connection.execute("CREATE TABLE IF NOT EXISTS predictions (position INTEGER PRIMARY KEY, labels TEXT NOT NULL)")
        saved = connection.execute("SELECT position, labels FROM predictions ORDER BY position")
        results = []
        for position, labels in saved:
            if position != len(results) or position >= len(samples):
                raise ValueError("Validation checkpoint does not match the sample sequence")
            results.append(json.loads(labels))
        progress(len(results))
        for position in range(len(results), len(samples)):
            check_active()
            labels = await infer(samples[position], position)
            check_active()
            with connection:
                connection.execute("INSERT INTO predictions VALUES (?, ?)", (position, json.dumps(labels)))
            results.append(labels)
            progress(len(results))
        return results
