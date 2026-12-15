#!/usr/bin/env bash
# Self-contained optional setup hook for `nl-planner` (`sauce module setup nl-planner [install|uninstall|status]`).
# Installs local GGUF model + systemd user service for GPU-accelerated grammar-constrained Tier-2 planning.

set -euo pipefail

ACTION="${1:-install}"
CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
MODEL_DIR="$DATA_DIR/sauce/models"
MODEL_FILE="$MODEL_DIR/Qwen2.5-1.5B-Instruct-Q4_K_M.gguf"
MODEL_URL="https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf"
UNIT_DIR="$CFG_DIR/systemd/user"
UNIT_FILE="$UNIT_DIR/sauce-llm.service"
HOST="${SAUCE_LLM_HOST:-127.0.0.1}"
PORT="${SAUCE_LLM_PORT:-11435}"
NGL="${SAUCE_LLM_NGL:-0}"

find_llama_bin() {
	if command -v llama-server >/dev/null 2>&1; then
		command -v llama-server
		return 0
	fi
	if command -v llama-cpp-server >/dev/null 2>&1; then
		command -v llama-cpp-server
		return 0
	fi
	return 1
}

case "$ACTION" in
	status)
		echo "Model file : $MODEL_FILE ($( [[ -f "$MODEL_FILE" ]] && du -h "$MODEL_FILE" | cut -f1 || echo 'missing' ))"
		if LLAMA_BIN="$(find_llama_bin)"; then
			echo "Server bin : $LLAMA_BIN"
		else
			echo "Server bin : missing (install 'llama-cpp' via dnf/pacman or build llama.cpp)"
		fi
		echo "Unit file  : $UNIT_FILE ($( [[ -f "$UNIT_FILE" ]] && echo 'present' || echo 'missing' ))"
		if command -v systemctl >/dev/null 2>&1; then
			systemctl --user is-active sauce-llm.service 2>/dev/null || echo "Service    : inactive"
		fi
		;;

	uninstall)
		if command -v systemctl >/dev/null 2>&1; then
			systemctl --user disable --now sauce-llm.service >/dev/null 2>&1 || true
		fi
		rm -f "$UNIT_FILE"
		if command -v systemctl >/dev/null 2>&1; then
			systemctl --user daemon-reload >/dev/null 2>&1 || true
		fi
		echo "[nl-planner] Removed $UNIT_FILE (kept model at $MODEL_FILE; delete manually if unwanted)."
		;;

	install)
		mkdir -p "$MODEL_DIR" "$UNIT_DIR"
		if [[ ! -f "$MODEL_FILE" ]]; then
			echo "[nl-planner] Downloading Qwen2.5-1.5B-Instruct Q4_K_M (~1.0 GiB)..."
			if command -v curl >/dev/null 2>&1; then
				curl -fL --retry 3 -C - -o "$MODEL_FILE.part" "$MODEL_URL"
				mv -f "$MODEL_FILE.part" "$MODEL_FILE"
			elif command -v wget >/dev/null 2>&1; then
				wget -c -O "$MODEL_FILE.part" "$MODEL_URL"
				mv -f "$MODEL_FILE.part" "$MODEL_FILE"
			else
				echo "[nl-planner] Error: curl or wget required to download model." >&2
				exit 1
			fi
		else
			echo "[nl-planner] Model already present at $MODEL_FILE"
		fi

		LLAMA_BIN="$(find_llama_bin || true)"
		if [[ -z "$LLAMA_BIN" ]]; then
			echo "[nl-planner] 'llama-server' not found in PATH."
			if command -v dnf5 >/dev/null 2>&1 || command -v dnf >/dev/null 2>&1; then
				echo "  Install it with: sudo dnf install -y llama-cpp"
			elif command -v pacman >/dev/null 2>&1; then
				echo "  Install it with: sudo pacman -S --needed llama.cpp"
			else
				echo "  Install llama.cpp (providing llama-server) and re-run: sauce module setup nl-planner"
			fi
			LLAMA_BIN="/usr/bin/llama-server"
		fi

		ENV_LINES=""
		if [[ "$NGL" == "0" ]]; then
			ENV_LINES=$'Environment=HIP_VISIBLE_DEVICES=-1\nEnvironment=ROCR_VISIBLE_DEVICES=-1\n'
		fi

		cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Sauce Optional Tier-2 Natural Language Planner (llama.cpp)
After=default.target

[Service]
Type=simple
Slice=background.slice
${ENV_LINES}ExecStart=$LLAMA_BIN -m $MODEL_FILE --host $HOST --port $PORT -ngl $NGL -c 4096 -np 1
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

		echo "[nl-planner] Wrote $UNIT_FILE (http://$HOST:$PORT)"
		if [[ -x "$LLAMA_BIN" ]] && command -v systemctl >/dev/null 2>&1; then
			systemctl --user daemon-reload
			systemctl --user enable --now sauce-llm.service
			echo "[nl-planner] Started sauce-llm.service"
		else
			echo "[nl-planner] Once llama-server is installed, run: systemctl --user daemon-reload && systemctl --user enable --now sauce-llm.service"
		fi
		;;

	*)
		echo "Usage: $0 [install|uninstall|status]" >&2
		exit 2
		;;
esac
