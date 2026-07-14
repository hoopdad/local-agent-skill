---
name: local-agent
description: Build, configure, and deploy custom AI agents using a visual Canvas builder. Supports local Ollama models (llama3.2, phi3, mistral, codellama, etc.) and cloud models (GPT-4o, Claude, Phi-4). Configure model, system instructions, tools, and WorkIQ M365 context, then export as a GitHub Copilot CLI extension or Azure AI Foundry agent config. Use when the user wants to "build an agent", "create a local agent", "configure an Ollama agent", "deploy an agent to Foundry", "make a custom assistant", or "set up a WorkIQ-powered agent".
---

# Local Agent Builder

This skill opens an interactive **Canvas** builder to configure an AI agent end-to-end:
- **Model**: local Ollama models (auto-detected) or cloud models
- **Instructions**: system prompt with persona presets
- **Tools**: web search, bash, file read, WorkIQ context injection
- **Context**: smart WorkIQ M365 lookup for grounded agent behavior
- **Export**: GitHub Copilot CLI extension or Azure AI Foundry agent config

## ⚠️ Prerequisites

The `local-agent-builder` canvas is registered by the `local-agent` user extension at
`~/.copilot/extensions/local-agent/extension.mjs`. This extension must be loaded
(check with `extensions_manage({ operation: "list" })`). If not listed, call
`extensions_reload({})`.

## Workflow

### 1. Open the builder canvas

```
open_canvas({ canvasId: "local-agent-builder", instanceId: "agent-1" })
```

The canvas opens a visual form in a side panel. The user can interact with it directly.
You can also drive it programmatically using canvas actions (see below).

### 2. (Optional) List available Ollama models

```
local_agent_list_models()
```

Returns local Ollama models (if Ollama is running at localhost:11434) and cloud model presets.

### 3. Configure the agent

Use `invoke_canvas_action` to set configuration programmatically:

```
invoke_canvas_action({
  instanceId: "agent-1",
  actionName: "update_spec",
  input: {
    name: "azure-advisor",
    description: "Expert Azure infrastructure advisor",
    modelType: "ollama",        // or "cloud"
    model: "llama3.2",          // Ollama model name or cloud model ID
    instructions: "You are an expert Azure architect...",
    tools: ["web_search"],      // optional: web_search, bash, file_read, workiq_context
    outputDir: "./agents",      // where to write generated files
  }
})
```

### 4. Inject WorkIQ context (smart lookup)

When the user wants the agent to be grounded in their M365 data:

1. **Search WorkIQ** using the `workiq-ask` tool:
   ```
   workiq-ask({ query: "Azure project status and recent team updates" })
   ```

2. **Push results to the canvas**:
   ```
   invoke_canvas_action({
     instanceId: "agent-1",
     actionName: "set_workiq_context",
     input: {
       query: "Azure project status",
       results: [
         { id: "1", text: "<key fact from WorkIQ response>" },
         { id: "2", text: "<another fact>" },
       ]
     }
   })
   ```

3. The selected results are embedded in the generated agent's system prompt.

### 5. Export / Deploy

#### GitHub Copilot CLI Extension
```
invoke_canvas_action({
  instanceId: "agent-1",
  actionName: "generate_copilot_extension",
  input: { outputDir: ".github/extensions" }
})
```
This writes `extension.mjs` (and README.md) to `.github/extensions/<agent-name>/`.
Then reload: `extensions_reload({})`

#### Azure AI Foundry
```
invoke_canvas_action({
  instanceId: "agent-1",
  actionName: "generate_foundry_config",
  input: { outputDir: "./foundry-agents" }
})
```
This writes `agent.json` to `<outputDir>/<agent-name>/`.

## Canvas Actions Reference

| Action | Description |
|--------|-------------|
| `get_spec` | Get the current agent spec JSON |
| `update_spec` | Patch spec fields: name, description, model, modelType, instructions, tools, outputDir |
| `set_workiq_context` | Inject WorkIQ results as context (takes `{ query, results: [{id, text}] }`) |
| `generate_copilot_extension` | Write `extension.mjs` to disk |
| `generate_foundry_config` | Write `agent.json` to disk |

## Model Selection Guide

### Local (Ollama)
Best for: offline use, privacy-sensitive data, custom fine-tunes, free operation.
- `llama3.2` / `llama3.1` — General purpose, strong reasoning
- `phi3` / `phi3.5` — Microsoft SLM, fast and capable
- `codellama` / `deepseek-coder` — Code-focused tasks
- `mistral` — Fast general purpose
- `gemma2` — Google's lightweight model

Install a model: `ollama pull llama3.2`

### Cloud (Azure AI / OpenAI)
Best for: production deployments, complex reasoning, multimodal tasks.
- `gpt-4o` — Best for complex multi-step tasks
- `claude-sonnet-4-5` — Strong reasoning + tool use
- `phi-4` — Microsoft SLM for production

## Deploying Copilot Extension

After `generate_copilot_extension` writes the file:

1. The file is at `.github/extensions/<name>/extension.mjs`
2. Run `extensions_reload({})` to load it immediately
3. For permanent use: commit it to the repo

For local Ollama models, the generated extension calls `http://localhost:11434/api/chat`.

## Deploying to Azure AI Foundry

After `generate_foundry_config` writes `agent.json`:

1. Open Azure AI Foundry portal: https://ai.azure.com
2. Navigate to your project → Agents
3. Import the `agent.json` config
4. For Ollama models: the agent config includes the local endpoint — configure a relay or
   use Azure AI Foundry's custom model feature to point to your Ollama instance.

## WorkIQ Smart Lookup Pattern

Use WorkIQ as a "smart context" source for the agent's grounding:

```
# Step 1: Ask what context to gather
workiq-ask({ query: "What are the current priorities for the Azure lab project?" })

# Step 2: Extract key facts and push to canvas
invoke_canvas_action({
  instanceId: "agent-1",
  actionName: "set_workiq_context",
  input: {
    results: [
      { id: "p1", text: "Current sprint focuses on AKS cluster hardening (from meeting 7/10)" },
      { id: "p2", text: "Key blockers: NSG rules for egress traffic (raised by Mike)" },
    ]
  }
})
```

The agent's system prompt will then include this context, making it aware of your
real-world project state when answering questions.

## Iteration

This skill is designed for iteration. After exporting:
- Reload the extension and test it
- Come back to the canvas (`open_canvas` with the same `instanceId`) to refine
- Update the spec, re-export, reload

The canvas persists the spec in memory for the session. Across sessions, save the
generated `extension.mjs` and use it as your source of truth.
