# CARC deployment

Submit from the checkout containing `example_slurm_batch.sh`. The example requests one GPU, 12 CPU cores, 64 GB and 48 hours. Supply the account, partition, GPU and time limit approved for your allocation. The time request is a scheduling limit for the whole session.

1. Install dependencies with `npm ci` in both `backend` and `frontend`. The script uses the installed Node runtime or loads NVM from `$NVM_DIR`. Install the Python requirements in `pybackend/venv`, or set `PYTHON_BIN` to the Python executable in your CARC environment. Use a CUDA-compatible PyTorch build for local GPU embeddings.
2. Place the CARC-compatible MongoDB server, Mongo shell and Ollama binaries in `bin/`. Set `OLLAMA_MODELS` to the existing model directory when upgrading. Preload the selected Ollama model and the local sentence-transformer model where the compute node can read them.
3. Configure the repository-root `.env` with the deployment's database name, collection names and JWT secrets. For the local GPU workflow set `DB_CONN_STRING=mongodb://127.0.0.1:27017`, `LLM_PROVIDER=ollama`, `EMBEDDINGS_PROVIDER=local`, and `APP_MODE=DEFAULT`. Preserve the existing secrets and database directory when upgrading. Set `MONGO_DATA` if it lives outside `pybackend/data/mongodb`.
4. Run `sbatch --account=YOUR_ACCOUNT --partition=YOUR_PARTITION example_slurm_batch.sh`. The job checks MongoDB, Ollama, FastAPI, Express and the Vite API proxy before opening the existing localhost.run tunnel. The job output identifies its per-job log directory. Use one job per deployment and database directory.
5. Keep the project data directories on storage that persists between allocations. An interrupted D_val evaluation can resume on retry with the same task, dataset, stage, model and codebook. Completed predictions live under `metrics/validation-checkpoints`. The dashboard receives validation metrics only after all rows finish.

## Two indicators on one dataset

In **Create Dashboard**, upload one CSV with the shared records, a text column and one prediction column per indicator. Enter the first prediction column and upload its labels JSON. Choose **Add second indicator**, enter its prediction column and upload its own labels JSON. Optional ID and timestamp columns enable record histories and time plots. The dashboard shows both indicators together, identifies each by its CSV column, and calculates each distribution using that indicator's classified rows.
