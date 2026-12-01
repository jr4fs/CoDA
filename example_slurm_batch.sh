#!/bin/bash
#SBATCH --job-name=codebook
#SBATCH --nodes=1
#SBATCH --ntasks=1
#SBATCH --cpus-per-task=12
#SBATCH --mem=64G
#SBATCH --time=48:00:00
#SBATCH --gres=gpu:1         
#SBATCH --output=fastapi-%j.out
#SBATCH --error=fastapi-%j.err

set -eo pipefail
umask 077

PROJECT=${PROJECT_DIR:-${SLURM_SUBMIT_DIR:?Submit from the repository root}}
NVM_DIR=${NVM_DIR:-$HOME/.nvm}
module purge
module load gcc/13.3.0 cuda/12.6.3 cudnn/8.9.7.29-12-cuda
if [[ -s "$NVM_DIR/nvm.sh" ]]; then source "$NVM_DIR/nvm.sh"; fi

export OPENBLAS_NUM_THREADS=$SLURM_CPUS_PER_TASK
export OMP_NUM_THREADS=$SLURM_CPUS_PER_TASK
export MKL_NUM_THREADS=$SLURM_CPUS_PER_TASK
export OLLAMA_MODELS=${OLLAMA_MODELS:-"$PROJECT/ollama_models"}
export LD_LIBRARY_PATH="/lib64:${CUDA_HOME:+$CUDA_HOME/lib64:}$PROJECT/bin/lib/ollama:${LD_LIBRARY_PATH:-}"
MONGO_DATA=${MONGO_DATA:-"$PROJECT/pybackend/data/mongodb"}
logdir="$PROJECT/logs/$SLURM_JOB_ID"
mkdir -p "$MONGO_DATA" "$OLLAMA_MODELS" "$logdir"
pids=()
cleanup() {
  trap - EXIT
  if (( ${#pids[@]} )); then
    kill "${pids[@]}" 2>/dev/null || true
    wait "${pids[@]}" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

# Probe the actual service and check that the process launched here still owns the job.
ready() {
  local pid=$1 name=$2 attempt
  shift 2
  for ((attempt=0; attempt<180; attempt++)); do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    if "$@" >/dev/null 2>&1 && kill -0 "$pid" 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "$name did not become ready. See $logdir/$name.log" >&2
  return 1
}

"$PROJECT/bin/mongod" --dbpath "$MONGO_DATA" --port 27017 --bind_ip 127.0.0.1 >"$logdir/mongo.log" 2>&1 &
pids+=("$!")
ready "$!" mongo timeout 5 "$PROJECT/bin/mongosh" --quiet --port 27017 --eval 'quit(db.runCommand({ping:1}).ok ? 0 : 1)'

"$PROJECT/bin/ollama" serve >"$logdir/ollama.log" 2>&1 &
pids+=("$!")
ready "$!" ollama curl -fsS --max-time 2 http://127.0.0.1:11434/api/tags

cd "$PROJECT/pybackend"
PYTHONUNBUFFERED=1 "${PYTHON_BIN:-$PROJECT/pybackend/venv/bin/python}" -m uvicorn main:app --host 127.0.0.1 --port 8000 >"$logdir/python.log" 2>&1 &
pids+=("$!")
ready "$!" python curl -fsS --max-time 2 http://127.0.0.1:8000/

cd "$PROJECT/backend"
PORT=8080 ./node_modules/.bin/tsx src/index.ts >"$logdir/backend.log" 2>&1 &
pids+=("$!")
ready "$!" backend curl -fsS --max-time 2 http://127.0.0.1:8080/health

cd "$PROJECT/frontend"
./node_modules/.bin/vite --host 127.0.0.1 --port 5173 --strictPort >"$logdir/frontend.log" 2>&1 &
pids+=("$!")
ready "$!" frontend curl -fsS --max-time 2 http://127.0.0.1:5173/api/config
echo "Dashboard ready on $(hostname):5173. Service logs: $logdir"
ssh -T -o ExitOnForwardFailure=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
    -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -R 80:127.0.0.1:5173 \
    ssh.localhost.run >"$logdir/tunnel.log" 2>&1 &
pids+=("$!")
echo "Tunnel address and status: $logdir/tunnel.log"
for pid in "${pids[@]}"; do
  kill -0 "$pid" 2>/dev/null || { echo "A service stopped during startup. See $logdir." >&2; exit 1; }
done
wait -n || true
echo "A service exited. See $logdir." >&2
exit 1
