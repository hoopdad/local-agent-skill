#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="$HOME/.copilot/extensions/local-agent"
SKILL_DIR="$HOME/.copilot/skills/local-agent"

echo "Installing local-agent-skill..."

# Extension
mkdir -p "$EXT_DIR"
cp "$SCRIPT_DIR/extension.mjs" "$EXT_DIR/extension.mjs"
echo "  [✓] Extension  → $EXT_DIR/extension.mjs"

# Skill
mkdir -p "$SKILL_DIR"
cp "$SCRIPT_DIR/SKILL.md" "$SKILL_DIR/SKILL.md"
echo "  [✓] Skill      → $SKILL_DIR/SKILL.md"

echo ""
echo "Done. In GitHub Copilot CLI, run:"
echo '  extensions_reload({})'
echo ""
echo "Then open the builder:"
echo '  open_canvas({ canvasId: "local-agent-builder", instanceId: "my-agent" })'
echo ""
echo "Recommended Ollama model (optional):"
echo "  ollama pull qwen2.5-coder:7b"
