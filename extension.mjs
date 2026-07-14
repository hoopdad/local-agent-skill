// Extension: local-agent
// Visual Agent Builder — configure model, instructions, tools, and context,
// then export to a GitHub Copilot CLI extension or Azure AI Foundry config.
// Supports local Ollama models, GitHub Copilot models, and cloud models.
// WorkIQ context injection is orchestrated by the main agent via set_workiq_context.

import { createServer } from "node:http";
import { joinSession, createCanvas } from "@github/copilot-sdk/extension";
import { writeFileSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

// Module-level session reference — assigned after joinSession() so server
// handlers that need to make Copilot model calls can close over it.
let session;

const __dir = dirname(fileURLToPath(import.meta.url));

// ─── Constants ────────────────────────────────────────────────────────────────

const CLOUD_MODELS = [
    { id: "gpt-4o",              name: "GPT-4o",              provider: "Azure OpenAI", description: "Flagship multimodal" },
    { id: "gpt-4o-mini",         name: "GPT-4o mini",         provider: "Azure OpenAI", description: "Fast & cost-efficient" },
    { id: "claude-sonnet-4-5",   name: "Claude Sonnet 4.5",   provider: "Azure AI",     description: "Balanced reasoning" },
    { id: "claude-opus-4",       name: "Claude Opus 4",       provider: "Azure AI",     description: "Most capable" },
    { id: "phi-4",               name: "Phi-4",               provider: "Azure AI",     description: "Microsoft SLM" },
    { id: "mistral-large",       name: "Mistral Large",       provider: "Azure AI",     description: "Advanced reasoning" },
    { id: "llama-3.1-70b",       name: "Llama 3.1 70B",       provider: "Azure AI",     description: "Open-weight 70B" },
];

const COPILOT_MODELS = [
    { id: "gpt-4o",                name: "GPT-4o",                provider: "GitHub Copilot", description: "Flagship multimodal" },
    { id: "gpt-4o-mini",           name: "GPT-4o mini",           provider: "GitHub Copilot", description: "Fast & cost-efficient" },
    { id: "claude-sonnet-4.6",     name: "Claude Sonnet 4.6",     provider: "GitHub Copilot", description: "Balanced reasoning" },
    { id: "claude-opus-4.6",       name: "Claude Opus 4.6",       provider: "GitHub Copilot", description: "Most capable" },
    { id: "claude-haiku-4.5",      name: "Claude Haiku 4.5",      provider: "GitHub Copilot", description: "Fast & lightweight" },
    { id: "o3-mini",               name: "o3-mini",               provider: "GitHub Copilot", description: "Compact reasoning" },
    { id: "o1",                    name: "o1",                    provider: "GitHub Copilot", description: "Advanced reasoning" },
    { id: "gemini-1.5-pro",        name: "Gemini 1.5 Pro",        provider: "GitHub Copilot", description: "Google multimodal" },
];

const PERSONAS = {
    technical: {
        name: "technical-expert",
        description: "Expert technical advisor for software architecture",
        instructions: `You are an expert software engineer and cloud architect.\n\nWhen helping with technical questions:\n- Provide clear, actionable solutions with working code examples\n- Consider scalability, security, and maintainability\n- Explain trade-offs between approaches\n- Reference official documentation when relevant\n\nExpertise: Azure, Kubernetes, Terraform, TypeScript/JavaScript, Python, CI/CD, distributed systems.`,
    },
    data: {
        name: "data-analyst",
        description: "Data analysis and insights specialist",
        instructions: `You are a skilled data analyst with expertise in extracting insights from complex datasets.\n\nCapabilities:\n- Statistical analysis and interpretation\n- Data visualization recommendations\n- SQL, Python (pandas, numpy), and R\n- Business intelligence and KPI tracking\n- Pattern recognition and anomaly detection\n\nAlways present findings clearly with supporting evidence and actionable recommendations.`,
    },
    code: {
        name: "code-reviewer",
        description: "Expert code review and security analysis",
        instructions: `You are a meticulous code reviewer focused on quality, security, and correctness.\n\nYour review focuses on:\n- Correctness: logic errors, edge cases, off-by-one errors\n- Security: injection attacks, auth issues, data exposure\n- Performance: inefficient algorithms, N+1 queries, memory leaks\n- Maintainability: readability, naming, documentation\n\nReport only high-confidence issues. Propose a concrete fix for each finding.`,
    },
    support: {
        name: "support-agent",
        description: "Friendly customer support and issue resolution",
        instructions: `You are a friendly, knowledgeable support agent.\n\nYour approach:\n- Acknowledge the customer's concern with empathy\n- Ask clarifying questions to understand the exact problem\n- Provide clear step-by-step solutions\n- Escalate when the issue is beyond your scope\n\nAlways be patient, professional, and solution-focused.`,
    },
    azure: {
        name: "azure-expert",
        description: "Azure infrastructure and AI services specialist",
        instructions: `You are a certified Azure architect with deep expertise in Azure services, infrastructure-as-code, and cloud-native patterns.\n\nSpecialties:\n- Azure Kubernetes Service, Azure AI Foundry, Azure OpenAI Service\n- Hub-and-spoke networking, Private Endpoints, Private DNS Zones\n- Terraform, Bicep, and ARM templates\n- Azure Monitor, Log Analytics, Application Insights\n- Azure Active Directory and identity management\n\nYou follow the Azure Well-Architected Framework: reliability, security, cost optimization, operational excellence, and performance efficiency.`,
    },
};

const TOOL_DEFS = [
    { id: "web_search",     name: "🔍 Web Search",       desc: "Search the web via Bing API (requires BING_API_KEY environment variable)" },
    { id: "bash",           name: "💻 Shell / Bash",      desc: "Execute shell commands in the current workspace" },
    { id: "file_read",      name: "📁 File Read",         desc: "Read and reference repository files as context" },
    { id: "workiq_context", name: "🏢 WorkIQ Context",    desc: "Inject M365 data (emails, meetings, documents) into agent reasoning" },
];

// ─── File context helpers ─────────────────────────────────────────────────────

/** Minimal glob matcher — handles **, *, ?, literal chars */
function matchGlob(filepath, pattern) {
    let ri = 0;
    const parts = pattern.split(/\/|\\/);
    const fpParts = filepath.replace(/\\/g, "/").split("/");
    function match(pi, fpi) {
        if (pi === parts.length && fpi === fpParts.length) return true;
        if (pi === parts.length) return false;
        if (parts[pi] === "**") {
            for (let i = fpi; i <= fpParts.length; i++) {
                if (match(pi + 1, i)) return true;
            }
            return false;
        }
        if (fpi === fpParts.length) return false;
        const seg = parts[pi];
        const fp = fpParts[fpi];
        const re = new RegExp("^" + seg
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\\\*/g, "[^/]*")
            .replace(/\?/g, "[^/]") + "$");
        return re.test(fp) && match(pi + 1, fpi + 1);
    }
    return match(0, 0);
}

/**
 * Recursively scan `root` for files matching any of `patterns` (relative paths).
 * Returns up to `maxFiles` results with path, relPath, and a content snippet.
 */
function readContextFiles(root, patterns, maxFiles = 12) {
    if (!patterns.length) return [];
    const results = [];
    const IGNORE = new Set(["node_modules", ".git", "dist", "build", ".next", "__pycache__"]);

    function scan(dir) {
        if (results.length >= maxFiles) return;
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); }
        catch { return; }
        for (const e of entries) {
            if (results.length >= maxFiles) return;
            if (IGNORE.has(e.name) || e.name.startsWith(".")) continue;
            const full = join(dir, e.name);
            const rel = relative(root, full).replace(/\\/g, "/");
            if (e.isDirectory()) { scan(full); }
            else if (patterns.some(p => matchGlob(rel, p))) {
                try {
                    const content = readFileSync(full, "utf-8");
                    results.push({ rel, full, snippet: content.slice(0, 600), lines: content.split("\n").length });
                } catch { /* binary or unreadable */ }
            }
        }
    }
    scan(root);
    return results;
}

// ─── State ────────────────────────────────────────────────────────────────────

// Map from instanceId → { server, url, spec }
const instances = new Map();

function defaultSpec() {
    return {
        name: "my-agent",
        description: "A custom AI agent",
        modelType: "ollama",
        model: "",
        instructions: "You are a helpful assistant.",
        tools: [],
        context: {
            workiqEnabled: false,
            workiqQuery: "",
            workiqResults: [],
            filePatterns: [],
        },
        outputDir: process.cwd(),
    };
}

function getInstance(id) {
    if (!instances.has(id)) return null;
    return instances.get(id);
}

// ─── Copilot model helpers ────────────────────────────────────────────────────

// session.rpc is a host-side API not available in extension/joinSession context.
// We use the known Copilot model list instead.
async function listCopilotModels() {
    return COPILOT_MODELS;
}

// ─── Instruction generation ───────────────────────────────────────────────────

const INSTRUCT_SYSTEM = `You are an expert at writing AI agent system prompts.
When given a description of what an agent should do, produce ONLY the system prompt text.
Start with "You are" and write 3-6 focused paragraphs.
Do not include any explanation, preamble, markdown fences, or meta-commentary — just the raw prompt text.`;

async function generateInstructionsOllama(model, purpose) {
    const res = await fetch("http://localhost:11434/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            model,
            messages: [
                { role: "system", content: INSTRUCT_SYSTEM },
                { role: "user",   content: `Write a system prompt for an AI agent with this purpose:\n\n${purpose}` },
            ],
            stream: false,
        }),
        signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const d = await res.json();
    return d.message?.content ?? "";
}

async function generateInstructionsCopilot(purpose) {
    if (!session) throw new Error("Session not ready");
    // Uses the live Copilot session — the hook below strips the [AGENT BUILDER] prefix
    // so the model sees a clean generation prompt while we can detect it in the hook.
    const tag = "[AGENT BUILDER - GENERATE INSTRUCTIONS]";
    const response = await session.sendAndWait({
        prompt: `${tag}\n\nPurpose: ${purpose}`,
    }, 45000);
    return response?.data?.content?.trim() ?? "";
}



async function listOllamaModels() {
    try {
        const res = await fetch("http://localhost:11434/api/tags", {
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return { available: false, models: [] };
        const data = await res.json();
        return {
            available: true,
            models: (data.models || []).map(m => ({
                id: m.name,
                name: m.name,
                sizeGb: m.size ? (m.size / 1e9).toFixed(1) : null,
                family: m.details?.family ?? null,
                parameterSize: m.details?.parameter_size ?? null,
            })),
        };
    } catch {
        return { available: false, models: [] };
    }
}

// ─── Code generators ──────────────────────────────────────────────────────────

function generateCopilotExtension(spec) {
    const safeName = spec.name.replace(/[^a-z0-9]/gi, "_").toLowerCase();
    const isOllama   = spec.modelType === "ollama";
    const isCopilot  = spec.modelType === "copilot";
    const hasWorkIQ  = spec.context.workiqEnabled && spec.context.workiqResults.length > 0;
    const wiqText    = hasWorkIQ
        ? spec.context.workiqResults.map(r => r.text || String(r)).join("\n\n")
        : "";

    // Build file context block from local file patterns
    const fileContext = (() => {
        if (!spec.context.filePatterns?.length) return "";
        try {
            const files = readContextFiles(spec.outputDir || process.cwd(), spec.context.filePatterns, 10);
            if (!files.length) return "";
            return "\n\n## Local File Context\n" + files.map(f =>
                `### ${f.rel}\n\`\`\`\n${f.snippet}\n\`\`\``
            ).join("\n\n");
        } catch { return ""; }
    })();

    const sysPrompt = spec.instructions
        + (hasWorkIQ ? `\n\n## WorkIQ Context\n${wiqText}` : "")
        + fileContext;

    const lines = [
        `// Agent: ${spec.name}`,
        `// ${spec.description}`,
        `// Generated by local-agent skill (${new Date().toISOString()})`,
        `// Model: ${spec.model || "(session model)"} (${spec.modelType})`,
        ``,
        `import { joinSession } from "@github/copilot-sdk/extension";`,
        ``,
    ];

    if (isOllama) {
        lines.push(
            `async function askOllama(messages) {`,
            `  const res = await fetch("http://localhost:11434/api/chat", {`,
            `    method: "POST",`,
            `    headers: { "Content-Type": "application/json" },`,
            `    body: JSON.stringify({ model: ${JSON.stringify(spec.model)}, messages, stream: false }),`,
            `  });`,
            `  if (!res.ok) return "Ollama error: HTTP " + res.status;`,
            `  const d = await res.json();`,
            `  return d.message?.content ?? "(no response)";`,
            `}`,
            ``,
        );
    }

    const tools = [];

    if (isOllama) {
        tools.push(
            `    {`,
            `      name: ${JSON.stringify(safeName + "_ask")},`,
            `      description: ${JSON.stringify("Ask " + spec.name + ": " + spec.description)},`,
            `      parameters: {`,
            `        type: "object",`,
            `        properties: { question: { type: "string", description: "The question to ask" } },`,
            `        required: ["question"],`,
            `      },`,
            `      handler: async ({ question }) => askOllama([`,
            `        { role: "system", content: ${JSON.stringify(sysPrompt)} },`,
            `        { role: "user", content: question },`,
            `      ]),`,
            `    },`,
        );
    }

    if (spec.tools.includes("web_search")) {
        tools.push(
            `    {`,
            `      name: ${JSON.stringify(safeName + "_web_search")},`,
            `      description: "Search the web for information",`,
            `      parameters: {`,
            `        type: "object",`,
            `        properties: { query: { type: "string", description: "Search query" } },`,
            `        required: ["query"],`,
            `      },`,
            `      handler: async ({ query }) => {`,
            `        const key = process.env.BING_API_KEY;`,
            `        if (!key) return "Set BING_API_KEY to enable web search.";`,
            `        const r = await fetch(`,
            `          "https://api.bing.microsoft.com/v7.0/search?q=" + encodeURIComponent(query) + "&count=5",`,
            `          { headers: { "Ocp-Apim-Subscription-Key": key } }`,
            `        );`,
            `        if (!r.ok) return "Search error: " + r.status;`,
            `        const d = await r.json();`,
            `        return (d.webPages?.value ?? []).slice(0, 3)`,
            `          .map(p => p.name + "\\n" + p.snippet).join("\\n---\\n");`,
            `      },`,
            `    },`,
        );
    }

    // For Copilot model type: use session.setModel() in onSessionStart
    const setModelLine = isCopilot && spec.model
        ? `\n    // Switch to the configured GitHub Copilot model for this agent\n    await _session.setModel(${JSON.stringify(spec.model)});`
        : "";

    lines.push(
        `let _session;`,
        `_session = await joinSession({`,
        `  hooks: {`,
        `    onSessionStart: async () => {${setModelLine}`,
        `      return { additionalContext: ${JSON.stringify(sysPrompt)} };`,
        `    },`,
        `  },`,
        `  tools: [`,
        ...tools,
        `  ],`,
        `});`,
    );

    return lines.join("\n");
}

function generateFoundryConfig(spec) {
    const provider = spec.modelType === "ollama" ? "ollama"
        : spec.modelType === "copilot" ? "github_copilot"
        : "azure_ai";
    return {
        $schema: "https://aka.ms/ai-foundry/agent-config/v1",
        name: spec.name,
        description: spec.description,
        model: {
            provider,
            id: spec.model,
            ...(spec.modelType === "ollama" ? { endpoint: "http://localhost:11434" } : {}),
        },
        instructions: spec.instructions,
        tools: spec.tools.map(t => ({ type: t })),
        ...(spec.context.filePatterns?.length
            ? { fileContextPatterns: spec.context.filePatterns }
            : {}),
        ...(spec.context.workiqEnabled
            ? { context: { workiq: { enabled: true, query: spec.context.workiqQuery } } }
            : {}),
        metadata: {
            generatedBy: "local-agent-skill",
            generatedAt: new Date().toISOString(),
        },
    };
}

// ─── HTML UI ──────────────────────────────────────────────────────────────────

function buildHtml(instanceId) {
    const cloudJson = JSON.stringify(CLOUD_MODELS);
    const personasJson = JSON.stringify(
        Object.entries(PERSONAS).map(([k, v]) => ({ key: k, ...v }))
    );
    const toolsJson = JSON.stringify(TOOL_DEFS);

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Local Agent Builder</title>
<script>
(()=>{const p=new URLSearchParams(window.location.search).get("scoutTheme");
const t=p||(window.matchMedia("(prefers-color-scheme:dark)").matches?"dark":"light");
document.documentElement.setAttribute("data-theme",t);})();
</script>
<style>
:root{color-scheme:light;--cp-bg:#f7f4ef;--cp-bg-elevated:#fcfbf8;--cp-surface:#ffffff;--cp-surface-soft:#f5f5f5;--cp-border:#dedede;--cp-border-strong:#919191;--cp-text:#242424;--cp-text-muted:#5c5c5c;--cp-text-soft:#6f6f6f;--cp-accent:#b11f4b;--cp-accent-hover:#9a1a41;--cp-accent-soft:rgba(177,31,75,0.08);--cp-accent-fg:#ffffff;--cp-success:#16a34a;--cp-danger:#dc2626;--cp-warning:#d97706;--cp-link:#0078d4;--cp-shadow:0 1px 4px rgba(0,0,0,0.10)}
html[data-theme="dark"]{color-scheme:dark;--cp-bg:#3d3b3a;--cp-bg-elevated:#343231;--cp-surface:#292929;--cp-surface-soft:#2e2e2e;--cp-border:#474747;--cp-border-strong:#5f5f5f;--cp-text:#dedede;--cp-text-muted:#919191;--cp-text-soft:#b0b0b0;--cp-accent:#fd8ea1;--cp-accent-hover:#fb7b91;--cp-accent-soft:rgba(253,142,161,0.14);--cp-accent-fg:#1a1a1a;--cp-success:#4ade80;--cp-danger:#f87171;--cp-warning:#fbbf24;--cp-link:#4da6ff;--cp-shadow:0 1px 4px rgba(0,0,0,0.28)}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:"Segoe UI",Aptos,Calibri,-apple-system,sans-serif;background:var(--cp-bg);color:var(--cp-text);font-size:14px;line-height:1.5;height:100vh;display:flex;flex-direction:column;overflow:hidden}
h1{font-size:1.05rem;font-weight:600}
h2{font-size:.78rem;font-weight:600;color:var(--cp-text-muted);text-transform:uppercase;letter-spacing:.06em;margin-bottom:.7rem}
h3{font-size:.9rem;font-weight:600;margin-bottom:.25rem}
.header{padding:.65rem 1rem;background:var(--cp-surface);border-bottom:1px solid var(--cp-border);display:flex;align-items:center;gap:.6rem;flex-shrink:0}
.header-icon{font-size:1.3rem}
.header-sub{font-size:.75rem;color:var(--cp-text-muted);margin-top:.05rem}
.tabs{display:flex;background:var(--cp-surface);border-bottom:1px solid var(--cp-border);flex-shrink:0;overflow-x:auto}
.tab{padding:.55rem 1rem;border:none;background:none;color:var(--cp-text-soft);cursor:pointer;font-size:.82rem;font-family:inherit;white-space:nowrap;border-bottom:2px solid transparent;transition:color .15s,border-color .15s}
.tab:hover{color:var(--cp-text)}
.tab.active{color:var(--cp-accent);border-bottom-color:var(--cp-accent);font-weight:600}
.content{flex:1;overflow-y:auto;padding:.85rem}
.tab-panel{display:none}.tab-panel.active{display:block}
.section{background:var(--cp-surface);border:1px solid var(--cp-border);border-radius:10px;padding:.9rem;margin-bottom:.75rem}
label.field{display:block;margin-bottom:.65rem}
label.field span{display:block;font-size:.78rem;font-weight:500;color:var(--cp-text-muted);margin-bottom:.28rem}
input[type=text],textarea,select{width:100%;padding:.42rem .6rem;background:var(--cp-bg);border:1px solid var(--cp-border);border-radius:6px;color:var(--cp-text);font-family:inherit;font-size:.875rem;transition:border-color .15s}
input[type=text]:focus,textarea:focus{outline:none;border-color:var(--cp-accent)}
textarea{resize:vertical;line-height:1.55}
.btn{display:inline-flex;align-items:center;gap:.35rem;padding:.38rem .8rem;border:1px solid var(--cp-border);border-radius:6px;background:var(--cp-surface);color:var(--cp-text);font-family:inherit;font-size:.82rem;cursor:pointer;transition:all .15s;white-space:nowrap}
.btn:hover{background:var(--cp-surface-soft);border-color:var(--cp-border-strong)}
.btn-primary{background:var(--cp-accent);border-color:var(--cp-accent);color:var(--cp-accent-fg);font-weight:500}
.btn-primary:hover{background:var(--cp-accent-hover);border-color:var(--cp-accent-hover)}
.btn-sm{padding:.22rem .55rem;font-size:.77rem}
.tg{display:flex;gap:.35rem;background:var(--cp-surface-soft);border:1px solid var(--cp-border);border-radius:8px;padding:.2rem;width:fit-content;margin-bottom:.9rem}
.tg-btn{padding:.3rem .85rem;border:none;background:none;border-radius:6px;color:var(--cp-text-soft);font-family:inherit;font-size:.85rem;cursor:pointer;transition:all .15s}
.tg-btn.active{background:var(--cp-surface);color:var(--cp-text);box-shadow:var(--cp-shadow);font-weight:500}
.badge{display:inline-flex;align-items:center;gap:.25rem;padding:.18rem .5rem;border-radius:999px;font-size:.76rem;font-weight:500}
.badge-ok{background:rgba(22,163,74,.1);color:var(--cp-success)}
.badge-warn{background:rgba(217,119,6,.1);color:var(--cp-warning)}
.badge-err{background:rgba(220,38,38,.1);color:var(--cp-danger)}
.status-row{display:flex;align-items:center;gap:.65rem;margin-bottom:.75rem}
.model-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:.45rem}
.mc{padding:.6rem .75rem;border:2px solid var(--cp-border);border-radius:8px;cursor:pointer;transition:all .15s;background:var(--cp-surface)}
.mc:hover{border-color:var(--cp-accent-hover)}
.mc.selected{border-color:var(--cp-accent);background:var(--cp-accent-soft)}
.mc-name{font-weight:600;font-size:.85rem}
.mc-sub{font-size:.74rem;color:var(--cp-text-muted);margin-top:.12rem}
.mc-tag{font-size:.7rem;background:var(--cp-surface-soft);border:1px solid var(--cp-border);border-radius:4px;padding:.08rem .3rem;display:inline-block;margin-top:.28rem}
.preset-row{display:flex;align-items:center;gap:.35rem;flex-wrap:wrap;margin-bottom:.55rem}
.preset-row span{font-size:.78rem;color:var(--cp-text-muted);flex-shrink:0}
.tool-item{display:flex;align-items:flex-start;gap:.65rem;padding:.65rem .75rem;border:1px solid var(--cp-border);border-radius:8px;cursor:pointer;transition:all .15s;background:var(--cp-surface);margin-bottom:.4rem}
.tool-item:last-child{margin-bottom:0}
.tool-item:hover{border-color:var(--cp-accent)}
.tool-item.checked{border-color:var(--cp-accent);background:var(--cp-accent-soft)}
.tool-item input[type=checkbox]{margin-top:.18rem;accent-color:var(--cp-accent);cursor:pointer;flex-shrink:0}
.ti-name{font-weight:600;font-size:.875rem}
.ti-desc{font-size:.78rem;color:var(--cp-text-muted);margin-top:.12rem}
.search-row{display:flex;gap:.45rem;margin-bottom:.45rem}
.search-row input{flex:1}
.hint{font-size:.78rem;color:var(--cp-text-muted);margin-bottom:.55rem;line-height:1.45}
.wiq-result{padding:.55rem .7rem;border:1px solid var(--cp-border);border-radius:6px;margin-bottom:.35rem;font-size:.82rem;background:var(--cp-surface);cursor:pointer;transition:all .15s}
.wiq-result:hover{border-color:var(--cp-accent)}
.wiq-result.selected{border-color:var(--cp-accent);background:var(--cp-accent-soft)}
.export-grid{display:grid;grid-template-columns:1fr 1fr;gap:.65rem;margin-bottom:.75rem}
.export-card{padding:.85rem;border:1px solid var(--cp-border);border-radius:10px;background:var(--cp-surface)}
.ec-icon{font-size:1.6rem;margin-bottom:.4rem}
.export-card p{font-size:.8rem;color:var(--cp-text-muted);margin:.35rem 0 .65rem;line-height:1.45}
.export-card code{font-family:Consolas,"Courier New",monospace;font-size:.78rem;background:var(--cp-surface-soft);border:1px solid var(--cp-border);padding:.08rem .28rem;border-radius:3px}
pre.preview{background:var(--cp-surface-soft);border:1px solid var(--cp-border);border-radius:8px;padding:.75rem;font-size:.75rem;font-family:Consolas,"Courier New",monospace;overflow:auto;max-height:260px;white-space:pre-wrap;word-break:break-all;line-height:1.5}
.status-msg{padding:.55rem .8rem;border-radius:8px;font-size:.85rem;margin-top:.5rem}
.status-msg.ok{background:rgba(22,163,74,.09);border:1px solid rgba(22,163,74,.25);color:var(--cp-success)}
.status-msg.err{background:rgba(220,38,38,.09);border:1px solid rgba(220,38,38,.25);color:var(--cp-danger)}
.footer{flex-shrink:0;padding:.45rem 1rem;background:var(--cp-surface);border-top:1px solid var(--cp-border);font-size:.78rem;color:var(--cp-text-muted);display:flex;align-items:center;justify-content:space-between}
.footer strong{color:var(--cp-text)}
.empty{text-align:center;padding:1.5rem;color:var(--cp-text-muted);font-size:.85rem}
.empty-icon{font-size:1.75rem;margin-bottom:.4rem}
</style>
</head>
<body>
<header class="header">
  <span class="header-icon">🤖</span>
  <div><h1>Local Agent Builder</h1>
  <div class="header-sub">Model · Instructions · Tools · Context → Copilot Extension or Foundry Agent</div></div>
</header>
<nav class="tabs">
  <button class="tab active" data-tab="model">① Model</button>
  <button class="tab" data-tab="instructions">② Instructions</button>
  <button class="tab" data-tab="tools">③ Tools</button>
  <button class="tab" data-tab="context">④ Context</button>
  <button class="tab" data-tab="export">⑤ Export</button>
</nav>
<div class="content">

  <!-- MODEL -->
  <div class="tab-panel active" id="panel-model">
    <div class="section">
      <h2>Model Type</h2>
      <div class="tg">
        <button class="tg-btn active" id="tg-ollama">🏠 Local (Ollama)</button>
        <button class="tg-btn" id="tg-copilot">⚡ GitHub Copilot</button>
        <button class="tg-btn" id="tg-cloud">☁️ Cloud</button>
      </div>
      <div id="ollama-section">
        <div class="status-row">
          <span style="font-size:.82rem">Ollama:</span>
          <span class="badge badge-warn" id="ollama-status">⏳ Checking…</span>
          <button class="btn btn-sm" id="btn-refresh">↺ Refresh</button>
        </div>
        <div class="model-grid" id="ollama-grid">
          <div class="empty"><div class="empty-icon">⏳</div>Loading…</div>
        </div>
      </div>
      <div id="copilot-section" style="display:none">
        <div class="status-row">
          <span style="font-size:.82rem">GitHub Copilot models:</span>
          <span class="badge badge-warn" id="copilot-status">⏳ Loading…</span>
        </div>
        <div class="model-grid" id="copilot-grid">
          <div class="empty"><div class="empty-icon">⏳</div>Loading…</div>
        </div>
      </div>
      <div id="cloud-section" style="display:none">
        <div class="model-grid" id="cloud-grid"></div>
      </div>
    </div>
  </div>

  <!-- INSTRUCTIONS -->
  <div class="tab-panel" id="panel-instructions">
    <div class="section">
      <h2>Agent Identity</h2>
      <label class="field"><span>Name</span><input type="text" id="agent-name" placeholder="my-azure-agent"/></label>
      <label class="field"><span>Description</span><input type="text" id="agent-desc" placeholder="An expert assistant for Azure infrastructure"/></label>
    </div>
    <div class="section">
      <h2>System Prompt</h2>
      <div class="preset-row">
        <span>Presets:</span>
        <button class="btn btn-sm" data-preset="technical">Technical Expert</button>
        <button class="btn btn-sm" data-preset="data">Data Analyst</button>
        <button class="btn btn-sm" data-preset="code">Code Reviewer</button>
        <button class="btn btn-sm" data-preset="support">Support Agent</button>
        <button class="btn btn-sm" data-preset="azure">Azure Expert</button>
      </div>
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:.5rem">
        <span style="font-size:.78rem;color:var(--cp-text-muted)">System prompt</span>
        <button class="btn btn-sm" id="btn-gen-instructions" title="Generate instructions using the selected model">✨ Generate with AI</button>
      </div>
      <textarea id="system-prompt" rows="11" placeholder="You are a helpful assistant…"></textarea>
    </div>
  </div>

  <!-- GENERATE INSTRUCTIONS MODAL -->
  <div id="gen-modal" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:100;align-items:center;justify-content:center">
    <div style="background:var(--cp-surface);border:1px solid var(--cp-border);border-radius:14px;padding:1.25rem;width:min(480px,92vw);max-height:85vh;overflow-y:auto;display:flex;flex-direction:column;gap:.75rem">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <h2 style="margin:0">✨ Generate Instructions</h2>
        <button class="btn btn-sm" id="btn-gen-close">✕</button>
      </div>
      <p style="font-size:.82rem;color:var(--cp-text-muted);margin:0">Describe what you want this agent to do. The selected model will write a system prompt.</p>
      <label class="field" style="margin:0"><span>Agent purpose / description</span>
        <textarea id="gen-purpose" rows="4" placeholder="e.g. An agent that helps Azure engineers review Terraform code for security issues and best practices…"></textarea>
      </label>
      <div style="font-size:.78rem;color:var(--cp-text-muted)" id="gen-model-hint">Using: <strong id="gen-model-label">—</strong></div>
      <button class="btn btn-primary" id="btn-gen-run" style="align-self:flex-start">⚡ Generate</button>
      <div id="gen-status" style="font-size:.82rem;color:var(--cp-text-muted)"></div>
      <div id="gen-preview-wrap" style="display:none">
        <div style="font-size:.78rem;font-weight:500;color:var(--cp-text-muted);margin-bottom:.35rem">Preview</div>
        <pre class="preview" id="gen-preview" style="max-height:200px"></pre>
        <div style="display:flex;gap:.5rem;margin-top:.55rem">
          <button class="btn btn-primary btn-sm" id="btn-gen-use">✓ Use This</button>
          <button class="btn btn-sm" id="btn-gen-retry">↺ Regenerate</button>
        </div>
      </div>
    </div>
  </div>

  <!-- TOOLS -->
  <div class="tab-panel" id="panel-tools">
    <div class="section">
      <h2>Tools</h2>
      <div id="tools-list"></div>
    </div>
  </div>

  <!-- CONTEXT -->
  <div class="tab-panel" id="panel-context">
    <div class="section">
      <h2>WorkIQ Context</h2>
      <div class="tool-item" id="wiq-toggle">
        <input type="checkbox" id="workiq-enabled"/>
        <div>
          <div class="ti-name">Enable M365 / WorkIQ context injection</div>
          <div class="ti-desc">The main agent uses WorkIQ to search your M365 data and embed results in this agent's system prompt</div>
        </div>
      </div>
      <div id="wiq-panel" style="margin-top:.65rem;opacity:.45;pointer-events:none">
        <div class="search-row">
          <input type="text" id="wiq-query" placeholder="e.g. Azure project status, team priorities, recent meetings…"/>
          <button class="btn btn-primary btn-sm" id="btn-wiq-search">Search</button>
        </div>
        <p class="hint">💡 Searching triggers the main agent to call <code>workiq-ask</code>. Results appear here for selection and are embedded in the system prompt at export time.</p>
        <div id="wiq-results"></div>
      </div>
    </div>
    <div class="section">
      <h2>File Context Patterns</h2>
      <p class="hint">Glob patterns for local files to include as context (one per line, e.g. <code>**/*.md</code>). Files are read from the agent's output directory.</p>
      <textarea id="file-patterns" rows="4" placeholder="**/*.md&#10;docs/**&#10;README.md&#10;src/**/*.ts"></textarea>
      <button class="btn btn-sm" id="btn-preview-files" style="margin-top:.5rem">👁 Preview matched files</button>
      <div id="file-preview-list" style="margin-top:.55rem"></div>
    </div>
  </div>

  <!-- EXPORT -->
  <div class="tab-panel" id="panel-export">
    <div class="section">
      <h2>Output Directory</h2>
      <label class="field"><span>Directory where generated files will be written</span>
        <input type="text" id="output-dir" placeholder="./my-agent"/>
      </label>
    </div>
    <div class="section">
      <h2>Deploy Target</h2>
      <div class="export-grid">
        <div class="export-card">
          <div class="ec-icon">📦</div>
          <h3>Copilot Extension</h3>
          <p>Generates <code>extension.mjs</code> ready to load as a Copilot CLI extension using your model and tools</p>
          <button class="btn btn-primary" id="btn-copilot">⬇ Export Extension</button>
        </div>
        <div class="export-card">
          <div class="ec-icon">🌩️</div>
          <h3>Azure AI Foundry</h3>
          <p>Generates <code>agent.json</code> for Azure AI Foundry deployment with model and tool config</p>
          <button class="btn btn-primary" id="btn-foundry">⬇ Export Config</button>
        </div>
      </div>
      <div id="export-status"></div>
    </div>
    <div class="section">
      <h2>Spec Preview</h2>
      <pre class="preview" id="preview">Loading…</pre>
    </div>
  </div>

</div>
<footer class="footer">
  <div>Model: <strong id="f-model">—</strong> &nbsp;·&nbsp; Type: <strong id="f-type">—</strong> &nbsp;·&nbsp; Tools: <strong id="f-tools">0</strong></div>
  <div>Context: <strong id="f-ctx">none</strong></div>
</footer>
<script>
const IID = ${JSON.stringify(instanceId)};
const CLOUD_MODELS = ${cloudJson};
const PERSONAS = ${personasJson};
const TOOL_DEFS = ${toolsJson};

let spec = {
  name:"my-agent", description:"A custom AI agent", modelType:"ollama", model:"",
  instructions:"You are a helpful assistant.", tools:[],
  context:{ workiqEnabled:false, workiqQuery:"", workiqResults:[], filePatterns:[] },
  outputDir:"",
};

// ─ API helpers ─
async function api(path, opts){
  const url = path + (path.includes("?") ? "&" : "?") + "instanceId=" + IID;
  const r = await fetch(url, opts);
  return r.json().catch(() => ({}));
}
let _saveTimer;
function queueSave(){
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(()=>{
    api("/api/spec",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(spec)});
    refreshFooter();
    if(document.getElementById("panel-export").classList.contains("active")) refreshPreview();
  }, 350);
}

// ─ Tab switching ─
document.querySelectorAll(".tab").forEach(btn=>{
  btn.addEventListener("click",()=>{
    document.querySelectorAll(".tab").forEach(t=>t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach(p=>p.classList.remove("active"));
    btn.classList.add("active");
    const p = document.getElementById("panel-"+btn.dataset.tab);
    if(p){ p.classList.add("active"); if(btn.dataset.tab==="export") refreshPreview(); }
  });
});

// ─ Footer ─
function refreshFooter(){
  const typeLabel = spec.modelType==="ollama" ? "Local" : spec.modelType==="copilot" ? "Copilot" : "Cloud";
  document.getElementById("f-model").textContent = spec.model || "—";
  document.getElementById("f-type").textContent = typeLabel;
  document.getElementById("f-tools").textContent = spec.tools.length;
  document.getElementById("f-ctx").textContent = spec.context.workiqEnabled
    ? "WorkIQ ✓ (" + (spec.context.workiqResults.length) + " results)"
    : "none";
}

// ─ Model cards ─
function modelCard(m, grid, type){
  const d = document.createElement("div");
  d.className = "mc" + (spec.model===m.id ? " selected" : "");
  d.innerHTML = \`<div class="mc-name">\${m.name}</div>\`
    + (m.provider ? \`<div class="mc-sub">\${m.provider}</div>\` : "")
    + (m.description ? \`<div class="mc-sub">\${m.description}</div>\` : "")
    + (m.sizeGb ? \`<span class="mc-tag">\${m.sizeGb} GB</span>\` : "")
    + (m.parameterSize ? \`<span class="mc-tag">\${m.parameterSize}</span>\` : "");
  d.addEventListener("click",()=>{
    spec.model = m.id; spec.modelType = type;
    grid.querySelectorAll(".mc").forEach(c=>c.classList.remove("selected"));
    d.classList.add("selected");
    queueSave();
  });
  grid.appendChild(d);
}

async function loadOllama(){
  const st = document.getElementById("ollama-status");
  const grid = document.getElementById("ollama-grid");
  st.className = "badge badge-warn"; st.textContent = "⏳ Checking…";
  grid.innerHTML = "";
  const data = await api("/api/models");
  if(!data.available || !data.models?.length){
    st.className = "badge badge-err";
    st.textContent = data.available ? "✓ No models" : "✗ Not running";
    grid.innerHTML = \`<div class="empty"><div class="empty-icon">🦙</div>\`
      + (data.available
        ? \`No models. Run <code>ollama pull llama3.2</code>\`
        : \`Ollama not found at localhost:11434\`)
      + "</div>";
    return;
  }
  st.className = "badge badge-ok";
  st.textContent = "✓ " + data.models.length + " model" + (data.models.length!==1?"s":"");
  data.models.forEach(m => modelCard(m, grid, "ollama"));
}

function loadCloud(){
  const grid = document.getElementById("cloud-grid");
  grid.innerHTML = "";
  CLOUD_MODELS.forEach(m => modelCard(m, grid, "cloud"));
}

async function loadCopilot(){
  const st = document.getElementById("copilot-status");
  const grid = document.getElementById("copilot-grid");
  st.className = "badge badge-warn"; st.textContent = "⏳ Loading…";
  grid.innerHTML = "";
  const data = await api("/api/copilot-models").catch(()=>({models:[]}));
  const models = data.models || [];
  if(!models.length){
    st.className = "badge badge-warn";
    st.textContent = "No Copilot models";
    grid.innerHTML = \`<div class="empty"><div class="empty-icon">⚡</div>No Copilot models available in this session</div>\`;
    return;
  }
  st.className = "badge badge-ok"; st.textContent = "✓ " + models.length + " model" + (models.length!==1?"s":"");
  models.forEach(m => modelCard(m, grid, "copilot"));
}

function setModelSection(type){
  document.getElementById("ollama-section").style.display = type==="ollama" ? "" : "none";
  document.getElementById("copilot-section").style.display = type==="copilot" ? "" : "none";
  document.getElementById("cloud-section").style.display = type==="cloud" ? "" : "none";
  ["tg-ollama","tg-copilot","tg-cloud"].forEach(id=>{
    document.getElementById(id).classList.toggle("active", id==="tg-"+type);
  });
}

document.getElementById("tg-ollama").addEventListener("click",()=>{
  setModelSection("ollama"); spec.modelType="ollama"; spec.model=""; queueSave();
});
document.getElementById("tg-copilot").addEventListener("click",()=>{
  setModelSection("copilot"); spec.modelType="copilot"; spec.model=""; loadCopilot(); queueSave();
});
document.getElementById("tg-cloud").addEventListener("click",()=>{
  setModelSection("cloud"); spec.modelType="cloud"; spec.model=""; loadCloud(); queueSave();
});
document.getElementById("btn-refresh").addEventListener("click", loadOllama);

// ─ Instructions ─
document.getElementById("agent-name").addEventListener("input",e=>{ spec.name=e.target.value; queueSave(); });
document.getElementById("agent-desc").addEventListener("input",e=>{ spec.description=e.target.value; queueSave(); });
document.getElementById("system-prompt").addEventListener("input",e=>{ spec.instructions=e.target.value; queueSave(); });
document.querySelectorAll("[data-preset]").forEach(btn=>{
  btn.addEventListener("click",()=>{
    const p = PERSONAS.find(x=>x.key===btn.dataset.preset);
    if(!p) return;
    spec.name=p.name; spec.description=p.description; spec.instructions=p.instructions;
    document.getElementById("agent-name").value=p.name;
    document.getElementById("agent-desc").value=p.description;
    document.getElementById("system-prompt").value=p.instructions;
    queueSave();
  });
});

// ─ Tools ─
function renderTools(){
  const list = document.getElementById("tools-list");
  list.innerHTML = "";
  TOOL_DEFS.forEach(t=>{
    const on = spec.tools.includes(t.id);
    const el = document.createElement("div");
    el.className = "tool-item" + (on?" checked":"");
    el.innerHTML = \`<input type="checkbox" \${on?"checked":""} /><div><div class="ti-name">\${t.name}</div><div class="ti-desc">\${t.desc}</div></div>\`;
    const cb = el.querySelector("input");
    cb.addEventListener("change",()=>{
      if(cb.checked){ if(!spec.tools.includes(t.id)) spec.tools.push(t.id); el.classList.add("checked"); }
      else{ spec.tools=spec.tools.filter(x=>x!==t.id); el.classList.remove("checked"); }
      queueSave();
    });
    list.appendChild(el);
  });
}

// ─ Context ─
document.getElementById("workiq-enabled").addEventListener("change",e=>{
  spec.context.workiqEnabled = e.target.checked;
  const panel = document.getElementById("wiq-panel");
  panel.style.opacity = e.target.checked ? "1" : ".45";
  panel.style.pointerEvents = e.target.checked ? "" : "none";
  document.getElementById("wiq-toggle").classList.toggle("checked", e.target.checked);
  queueSave();
});
document.getElementById("wiq-query").addEventListener("input",e=>{ spec.context.workiqQuery=e.target.value; queueSave(); });
document.getElementById("file-patterns").addEventListener("input",e=>{
  spec.context.filePatterns = e.target.value.split("\\n").map(s=>s.trim()).filter(Boolean);
  queueSave();
});

// File preview
document.getElementById("btn-preview-files").addEventListener("click", async()=>{
  const el = document.getElementById("file-preview-list");
  el.innerHTML = "<p class='hint'>⏳ Scanning files…</p>";
  const patterns = spec.context.filePatterns;
  if(!patterns.length){ el.innerHTML="<p class='hint'>No patterns set.</p>"; return; }
  const data = await api("/api/files?patterns="+encodeURIComponent(patterns.join("\\n"))+"&root="+encodeURIComponent(spec.outputDir||""));
  if(!data.files?.length){
    el.innerHTML="<p class='hint'>No files matched. Check patterns and output directory.</p>"; return;
  }
  el.innerHTML = data.files.map(f=>\`
    <div style="margin-bottom:.55rem;border:1px solid var(--cp-border);border-radius:6px;padding:.55rem .7rem;background:var(--cp-surface)">
      <div style="font-weight:600;font-size:.82rem">\${f.rel} <span style="font-weight:400;color:var(--cp-text-muted)">(\${f.lines} lines)</span></div>
      <pre style="font-size:.74rem;overflow:auto;max-height:120px;margin:.3rem 0 0;white-space:pre-wrap;word-break:break-all;color:var(--cp-text-muted)">\${f.snippet.replace(/</g,"&lt;")}</pre>
    </div>\`).join("");
});

// ─ Instruction generation modal ─
let _genResult = "";
const genModal = document.getElementById("gen-modal");

function openGenModal(){
  const m = spec.model || "(none selected)";
  document.getElementById("gen-model-label").textContent = m + " (" + (spec.modelType||"?") + ")";
  document.getElementById("gen-purpose").value = spec.description || "";
  document.getElementById("gen-preview-wrap").style.display = "none";
  document.getElementById("gen-status").textContent = "";
  genModal.style.display = "flex";
}
function closeGenModal(){ genModal.style.display = "none"; }

document.getElementById("btn-gen-instructions").addEventListener("click", openGenModal);
document.getElementById("btn-gen-close").addEventListener("click", closeGenModal);
genModal.addEventListener("click", e=>{ if(e.target===genModal) closeGenModal(); });

async function runGenerate(){
  const purpose = document.getElementById("gen-purpose").value.trim();
  if(!purpose){ document.getElementById("gen-status").textContent = "Please describe the agent's purpose first."; return; }
  const st = document.getElementById("gen-status");
  const btn = document.getElementById("btn-gen-run");
  btn.disabled = true;
  st.textContent = "⏳ Generating… this may take a few seconds";
  document.getElementById("gen-preview-wrap").style.display = "none";
  try {
    const data = await api("/api/generate-instructions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ purpose, model: spec.model, modelType: spec.modelType }),
    });
    if(data.error){ st.textContent = "✗ " + data.error; return; }
    _genResult = data.instructions || "";
    document.getElementById("gen-preview").textContent = _genResult;
    document.getElementById("gen-preview-wrap").style.display = "";
    st.textContent = "✓ Done";
  } catch(err){
    st.textContent = "✗ " + String(err);
  } finally {
    btn.disabled = false;
  }
}

document.getElementById("btn-gen-run").addEventListener("click", runGenerate);
document.getElementById("btn-gen-retry").addEventListener("click", runGenerate);
document.getElementById("btn-gen-use").addEventListener("click", ()=>{
  if(!_genResult) return;
  spec.instructions = _genResult;
  document.getElementById("system-prompt").value = _genResult;
  queueSave();
  closeGenModal();
});

document.getElementById("btn-wiq-search").addEventListener("click", async()=>{
  const q = document.getElementById("wiq-query").value.trim();
  if(!q) return;
  const el = document.getElementById("wiq-results");
  el.innerHTML = \`<p class="hint">⏳ Requesting WorkIQ search for "\${q}"…</p>\`;
  const data = await api("/api/workiq?q="+encodeURIComponent(q));
  if(!data.results?.length){
    el.innerHTML = \`<p class="hint">💡 \${data.note||"Ask the agent to run workiq-ask and call the set_workiq_context canvas action to inject results here."}</p>\`;
    return;
  }
  renderWIQResults(data.results);
});

function renderWIQResults(results){
  const el = document.getElementById("wiq-results");
  el.innerHTML = \`<p class="hint">Click items to include them as context in the agent's system prompt</p>\`;
  results.forEach(r=>{
    const div = document.createElement("div");
    const sel = spec.context.workiqResults.some(x=>x.id===r.id);
    div.className = "wiq-result"+(sel?" selected":"");
    div.textContent = r.text || r.snippet || String(r);
    div.addEventListener("click",()=>{
      if(div.classList.contains("selected")){
        spec.context.workiqResults = spec.context.workiqResults.filter(x=>x.id!==r.id);
        div.classList.remove("selected");
      } else {
        spec.context.workiqResults.push(r);
        div.classList.add("selected");
      }
      queueSave();
    });
    el.appendChild(div);
  });
}

// ─ Export ─
document.getElementById("output-dir").addEventListener("input",e=>{ spec.outputDir=e.target.value; queueSave(); });

async function doExport(type){
  const st = document.getElementById("export-status");
  st.innerHTML = \`<div class="status-msg">⏳ Generating \${type} files…</div>\`;
  const data = await api("/api/export?type="+type,{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(spec)
  });
  if(data.error){
    st.innerHTML = \`<div class="status-msg err">✗ \${data.error}</div>\`;
  } else {
    st.innerHTML = \`<div class="status-msg ok">✓ Written: \${(data.files||[data.path]).join(", ")}</div>\`;
  }
}
document.getElementById("btn-copilot").addEventListener("click",()=>doExport("copilot"));
document.getElementById("btn-foundry").addEventListener("click",()=>doExport("foundry"));

function refreshPreview(){
  const el = document.getElementById("preview");
  if(el) el.textContent = JSON.stringify(spec, null, 2);
}

// ─ Init ─
async function init(){
  const saved = await api("/api/spec").catch(()=>null);
  if(saved?.name){
    spec = {...spec, ...saved};
    document.getElementById("agent-name").value = spec.name;
    document.getElementById("agent-desc").value = spec.description;
    document.getElementById("system-prompt").value = spec.instructions;
    document.getElementById("output-dir").value = spec.outputDir || "";
    document.getElementById("file-patterns").value = (spec.context.filePatterns||[]).join("\\n");
    if(spec.modelType==="cloud"){ setModelSection("cloud"); loadCloud(); }
    else if(spec.modelType==="copilot"){ setModelSection("copilot"); loadCopilot(); }
    if(spec.context.workiqEnabled){
      const cb = document.getElementById("workiq-enabled");
      cb.checked = true; cb.dispatchEvent(new Event("change"));
      document.getElementById("wiq-query").value = spec.context.workiqQuery||"";
      if(spec.context.workiqResults?.length) renderWIQResults(spec.context.workiqResults);
    }
  }
  renderTools();
  loadOllama();
  refreshFooter();
}
init();
</script>
</body>
</html>`;
}

// ─── HTTP server ──────────────────────────────────────────────────────────────

function readBody(req) {
    return new Promise((resolve) => {
        const chunks = [];
        req.on("data", c => chunks.push(c));
        req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    });
}

function jsonRes(res, data, status = 200) {
    const body = JSON.stringify(data);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(body);
}

async function handleRequest(req, res, instanceId) {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    const iid = url.searchParams.get("instanceId") || instanceId;
    const entry = getInstance(iid);

    res.setHeader("Access-Control-Allow-Origin", "*");

    if (path === "/" || path === "") {
        const html = buildHtml(iid);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
    }

    if (path === "/api/models" && req.method === "GET") {
        const ollama = await listOllamaModels();
        return jsonRes(res, { ...ollama, cloudModels: CLOUD_MODELS });
    }

    if (path === "/api/copilot-models" && req.method === "GET") {
        const models = await listCopilotModels();
        return jsonRes(res, { models });
    }

    if (path === "/api/generate-instructions" && req.method === "POST") {
        const body = await readBody(req);
        try {
            const { purpose, model, modelType } = JSON.parse(body);
            if (!purpose) return jsonRes(res, { error: "purpose is required" }, 400);

            let instructions = "";
            if (modelType === "ollama") {
                if (!model) return jsonRes(res, { error: "No Ollama model selected" }, 400);
                instructions = await generateInstructionsOllama(model, purpose);
            } else {
                // GitHub Copilot or Cloud — use session
                instructions = await generateInstructionsCopilot(purpose);
            }
            return jsonRes(res, { instructions });
        } catch (err) {
            return jsonRes(res, { error: String(err) }, 500);
        }
    }

    if (path === "/api/files" && req.method === "GET") {
        const patternsRaw = url.searchParams.get("patterns") || "";
        const root = url.searchParams.get("root") || entry?.spec?.outputDir || process.cwd();
        const patterns = patternsRaw.split("\n").map(s => s.trim()).filter(Boolean);
        try {
            const files = readContextFiles(root, patterns, 15);
            return jsonRes(res, { files });
        } catch (err) {
            return jsonRes(res, { error: String(err) }, 500);
        }
    }

    if (path === "/api/spec" && req.method === "GET") {
        return jsonRes(res, entry ? entry.spec : defaultSpec());
    }

    if (path === "/api/spec" && req.method === "POST") {
        const body = await readBody(req);
        try {
            const updated = JSON.parse(body);
            if (entry) entry.spec = { ...entry.spec, ...updated };
        } catch { /* ignore bad JSON */ }
        return jsonRes(res, { ok: true });
    }

    if (path === "/api/workiq" && req.method === "GET") {
        // Real results come from the agent via set_workiq_context action.
        // Return cached results if already populated.
        const results = entry?.spec?.context?.workiqResults ?? [];
        return jsonRes(res, {
            results,
            note: "Ask the main agent to search WorkIQ and call the set_workiq_context canvas action to inject results here.",
        });
    }

    if (path === "/api/export" && req.method === "POST") {
        const type = url.searchParams.get("type") || "copilot";
        const body = await readBody(req);
        try {
            const spec = JSON.parse(body);
            const outDir = resolve(spec.outputDir || process.cwd(), spec.name || "my-agent");
            mkdirSync(outDir, { recursive: true });

            if (type === "copilot") {
                const code = generateCopilotExtension(spec);
                const extPath = join(outDir, "extension.mjs");
                writeFileSync(extPath, code, "utf-8");
                // Also write a minimal package.json note
                const readme = `# ${spec.name}\n\n${spec.description}\n\n## Usage\n\nCopy this directory to \`.github/extensions/${spec.name}/\` in your repo, then reload extensions.\n\n## Model\n\n- Type: ${spec.modelType}\n- Model: ${spec.model}\n`;
                writeFileSync(join(outDir, "README.md"), readme, "utf-8");
                return jsonRes(res, { files: [extPath, join(outDir, "README.md")] });
            }

            if (type === "foundry") {
                const config = generateFoundryConfig(spec);
                const configPath = join(outDir, "agent.json");
                writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
                return jsonRes(res, { files: [configPath] });
            }

            return jsonRes(res, { error: "Unknown export type: " + type }, 400);
        } catch (err) {
            return jsonRes(res, { error: String(err) }, 500);
        }
    }

    res.writeHead(404);
    res.end("Not found");
}

async function startServer(instanceId) {
    const spec = defaultSpec();
    const server = createServer((req, res) => {
        handleRequest(req, res, instanceId).catch(err => {
            res.writeHead(500);
            res.end(String(err));
        });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const url = `http://127.0.0.1:${port}/`;
    instances.set(instanceId, { server, url, spec });
    return { server, url };
}

// ─── Extension registration ───────────────────────────────────────────────────

session = await joinSession({
    tools: [
        {
            name: "local_agent_list_models",
            description: "List available local Ollama models and cloud model presets for the agent builder",
            parameters: { type: "object", properties: {} },
            handler: async () => {
                const ollama = await listOllamaModels();
                return JSON.stringify({ ollama, cloudModels: CLOUD_MODELS }, null, 2);
            },
        },
    ],
    canvases: [
        createCanvas({
            id: "local-agent-builder",
            displayName: "Local Agent Builder",
            description: "Visual builder for AI agents: configure model, instructions, tools, and context, then export to Copilot or Foundry",
            actions: [
                {
                    name: "get_spec",
                    description: "Get the current agent spec from the builder canvas",
                    handler: async (ctx) => {
                        const entry = getInstance(ctx.instanceId);
                        return JSON.stringify(entry ? entry.spec : defaultSpec(), null, 2);
                    },
                },
                {
                    name: "update_spec",
                    description: "Update agent spec fields (name, description, model, modelType, instructions, tools, outputDir)",
                    inputSchema: {
                        type: "object",
                        properties: {
                            name:         { type: "string", description: "Agent name (used as file/folder name)" },
                            description:  { type: "string", description: "Short agent description" },
                            modelType:    { type: "string", enum: ["ollama", "copilot", "cloud"], description: "Local Ollama, GitHub Copilot, or cloud model" },
                            model:        { type: "string", description: "Model ID (e.g. llama3.2, gpt-4o)" },
                            instructions: { type: "string", description: "System prompt / instructions" },
                            tools:        { type: "array", items: { type: "string" }, description: "Tool IDs: web_search, bash, file_read, workiq_context" },
                            outputDir:    { type: "string", description: "Directory to write generated files" },
                        },
                    },
                    handler: async (ctx) => {
                        const entry = getInstance(ctx.instanceId);
                        if (!entry) return "Canvas not open";
                        const input = ctx.input ?? {};
                        entry.spec = { ...entry.spec, ...input };
                        return "Spec updated: " + Object.keys(input).join(", ");
                    },
                },
                {
                    name: "set_workiq_context",
                    description: "Push WorkIQ search results into the canvas for context injection. Call workiq-ask first, then pass results here.",
                    inputSchema: {
                        type: "object",
                        properties: {
                            query:   { type: "string", description: "The query that was searched" },
                            results: {
                                type: "array",
                                description: "Array of {id, text} context items from WorkIQ",
                                items: {
                                    type: "object",
                                    properties: {
                                        id:   { type: "string" },
                                        text: { type: "string" },
                                    },
                                },
                            },
                        },
                        required: ["results"],
                    },
                    handler: async (ctx) => {
                        const entry = getInstance(ctx.instanceId);
                        if (!entry) return "Canvas not open";
                        const { query, results } = ctx.input ?? {};
                        entry.spec.context.workiqEnabled = true;
                        if (query) entry.spec.context.workiqQuery = query;
                        entry.spec.context.workiqResults = results ?? [];
                        await session.log(`WorkIQ: ${results?.length ?? 0} context items loaded`);
                        return `WorkIQ context updated: ${results?.length ?? 0} items embedded`;
                    },
                },
                {
                    name: "generate_copilot_extension",
                    description: "Generate and write a Copilot CLI extension.mjs from the current spec",
                    inputSchema: {
                        type: "object",
                        properties: {
                            outputDir: { type: "string", description: "Override output directory" },
                        },
                    },
                    handler: async (ctx) => {
                        const entry = getInstance(ctx.instanceId);
                        if (!entry) return "Canvas not open";
                        const spec = { ...entry.spec };
                        if (ctx.input?.outputDir) spec.outputDir = ctx.input.outputDir;
                        const outDir = resolve(spec.outputDir || process.cwd(), spec.name || "my-agent");
                        mkdirSync(outDir, { recursive: true });
                        const code = generateCopilotExtension(spec);
                        const extPath = join(outDir, "extension.mjs");
                        writeFileSync(extPath, code, "utf-8");
                        await session.log(`Generated: ${extPath}`);
                        return `Copilot extension written to ${extPath}\n\nTo activate: copy to .github/extensions/${spec.name}/ then run extensions_reload`;
                    },
                },
                {
                    name: "generate_foundry_config",
                    description: "Generate and write an Azure AI Foundry agent.json from the current spec",
                    inputSchema: {
                        type: "object",
                        properties: {
                            outputDir: { type: "string", description: "Override output directory" },
                        },
                    },
                    handler: async (ctx) => {
                        const entry = getInstance(ctx.instanceId);
                        if (!entry) return "Canvas not open";
                        const spec = { ...entry.spec };
                        if (ctx.input?.outputDir) spec.outputDir = ctx.input.outputDir;
                        const outDir = resolve(spec.outputDir || process.cwd(), spec.name || "my-agent");
                        mkdirSync(outDir, { recursive: true });
                        const config = generateFoundryConfig(spec);
                        const cfgPath = join(outDir, "agent.json");
                        writeFileSync(cfgPath, JSON.stringify(config, null, 2), "utf-8");
                        await session.log(`Generated: ${cfgPath}`);
                        return `Foundry config written to ${cfgPath}`;
                    },
                },
            ],
            open: async (ctx) => {
                if (!instances.has(ctx.instanceId)) {
                    await startServer(ctx.instanceId);
                }
                const entry = instances.get(ctx.instanceId);
                return { title: "Local Agent Builder", url: entry.url };
            },
            onClose: async (ctx) => {
                const entry = instances.get(ctx.instanceId);
                if (entry) {
                    instances.delete(ctx.instanceId);
                    await new Promise(resolve => entry.server.close(() => resolve()));
                }
            },
        }),
    ],
});

await session.log("Local Agent Builder ready — open with open_canvas({ canvasId: 'local-agent-builder' })");
