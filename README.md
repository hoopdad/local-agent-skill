# local-agent-skill

A reusable **GitHub Copilot CLI skill** that opens a visual Canvas builder to design, configure, and deploy custom AI agents — locally via [Ollama](https://ollama.com), through GitHub Copilot, or pointed at cloud models — then export as a Copilot CLI extension or Azure AI Foundry config.

![Agent Builder Canvas](https://img.shields.io/badge/canvas-local--agent--builder-blue) ![Ollama](https://img.shields.io/badge/model-Ollama%20%7C%20GitHub%20Copilot%20%7C%20Cloud-green)

## What It Does

| Tab | Purpose |
|-----|---------|
| **① Model** | Pick from 🏠 Local (Ollama), ⚡ GitHub Copilot, or ☁️ Cloud models |
| **② Instructions** | Write or ✨ AI-generate a system prompt using the selected model |
| **③ Tools** | Toggle web search, bash, file read, WorkIQ M365 context |
| **④ Context** | Attach glob-pattern file context; inject WorkIQ M365 search results |
| **⑤ Export** | Generate `extension.mjs` (Copilot CLI) or `agent.json` (Foundry) |

The ✨ **Generate with AI** button sends your agent purpose description to the selected model and writes the system prompt for you — Ollama models run fully local, Copilot/Cloud models use the live session.

## Prerequisites

### 1. GitHub Copilot CLI

Install from [GitHub Copilot in the CLI](https://docs.github.com/en/copilot/github-copilot-in-the-cli).

### 2. Ollama (for local models)

```bash
# macOS / Linux
curl -fsSL https://ollama.com/install.sh | sh

# Windows
winget install Ollama.Ollama
```

Pull a recommended coding model:
```bash
ollama pull qwen2.5-coder:7b   # 4.7 GB — excellent code + reasoning
# or smaller options:
ollama pull llama3.2            # 2.0 GB — general purpose
ollama pull phi3.5              # 2.2 GB — Microsoft SLM
```

## Installation

### Windows (PowerShell)
```powershell
.\install.ps1
```

### macOS / Linux
```bash
chmod +x install.sh && ./install.sh
```

### Manual

```bash
# 1. Copy extension to Copilot user extensions
mkdir -p ~/.copilot/extensions/local-agent
cp extension.mjs ~/.copilot/extensions/local-agent/

# 2. Copy skill description
mkdir -p ~/.copilot/skills/local-agent
cp SKILL.md ~/.copilot/skills/local-agent/
```

Then in Copilot CLI:
```
extensions_reload({})
```

## Usage

Once installed, open the builder canvas:

```
open_canvas({ canvasId: "local-agent-builder", instanceId: "my-builder" })
```

Or just describe what you want to the Copilot CLI agent — the SKILL.md triggers it automatically:

> *"Build a local agent that reviews Terraform code for security issues"*

### Quick programmatic setup

```js
// List available Ollama models
local_agent_list_models()

// Configure via canvas action
invoke_canvas_action({
  instanceId: "my-builder",
  actionName: "update_spec",
  input: {
    name: "terraform-reviewer",
    modelType: "ollama",
    model: "qwen2.5-coder:7b",
    instructions: "You are an expert Terraform security reviewer...",
    tools: ["bash"],
    outputDir: ".github/extensions"
  }
})

// Export as Copilot extension
invoke_canvas_action({
  instanceId: "my-builder",
  actionName: "generate_copilot_extension",
  input: { outputDir: "~/.copilot/extensions" }
})

// Reload to activate
extensions_reload({})
```

## WorkIQ Context Injection

For agents that need to be grounded in live M365 data:

```js
// 1. Search WorkIQ
workiq-ask({ query: "current sprint priorities and blockers" })

// 2. Push results into the agent's system prompt
invoke_canvas_action({
  instanceId: "my-builder",
  actionName: "set_workiq_context",
  input: {
    results: [
      { id: "1", text: "Sprint priority: AKS cluster hardening" },
      { id: "2", text: "Blocker: NSG egress rules review" }
    ]
  }
})
```

## Export Targets

### GitHub Copilot CLI Extension (`extension.mjs`)

The generated extension:
- Registers a `<name>_ask` tool backed by your chosen model
- Injects the system prompt + file/WorkIQ context via `onSessionStart`
- For Ollama: calls `http://localhost:11434/api/chat` directly
- For GitHub Copilot: uses `session.setModel()` to switch models at runtime

Drop the output folder into `.github/extensions/<name>/` and reload.

### Azure AI Foundry (`agent.json`)

```json
{
  "$schema": "https://aka.ms/ai-foundry/agent-config/v1",
  "name": "my-agent",
  "model": { "provider": "ollama", "id": "qwen2.5-coder:7b" },
  "instructions": "...",
  "tools": [...]
}
```

Import in the [Azure AI Foundry portal](https://ai.azure.com) under your project → Agents.

## Canvas Actions

| Action | Input | Description |
|--------|-------|-------------|
| `get_spec` | — | Return current agent spec as JSON |
| `update_spec` | `{name, description, modelType, model, instructions, tools, outputDir}` | Patch spec fields |
| `set_workiq_context` | `{query?, results: [{id, text}]}` | Inject M365 context items |
| `generate_copilot_extension` | `{outputDir?}` | Write `extension.mjs` + README |
| `generate_foundry_config` | `{outputDir?}` | Write `agent.json` |

## Model Guide

| Type | Model | Size | Best For |
|------|-------|------|----------|
| Ollama | `qwen2.5-coder:7b` | 4.7 GB | Code review, technical agents |
| Ollama | `llama3.2` | 2.0 GB | General purpose |
| Ollama | `phi3.5` | 2.2 GB | Fast, Microsoft SLM |
| Copilot | `claude-sonnet-4.6` | — | Complex reasoning |
| Copilot | `gpt-4o` | — | Multimodal, production |
| Cloud | `gpt-4o` | — | Azure OpenAI |

## License

MIT
