

<div align="center">

<img src="https://raw.githubusercontent.com/yuseferi/opencode-litellm/main/assets/logo.svg" alt="opencode-litellm logo" width="128" height="128" />

# opencode-litellm

**[OpenCode CLI (v2; V1 deprecated) and Desktop](https://opencode.ai) + [LiteLLM](https://github.com/BerriAI/litellm) provider with zero configuration.**

[![Works with OpenCode](https://img.shields.io/badge/works%20with-OpenCode-7C5CFF?style=flat-square)](https://opencode.ai)
[![OpenCode V2 supported · V1 deprecated](https://img.shields.io/badge/OpenCode%20V2%20supported%20%C2%B7%20V1%20deprecated-orange?style=flat-square)](https://opencode.ai)
[![Powered by LiteLLM](https://img.shields.io/badge/powered%20by-LiteLLM-22D3EE?style=flat-square)](https://github.com/BerriAI/litellm)

[![npm version](https://img.shields.io/npm/v/opencode-plugin-litellm.svg?style=flat-square&color=cb3837&logo=npm)](https://www.npmjs.com/package/opencode-plugin-litellm)
[![npm downloads](https://img.shields.io/npm/dm/opencode-plugin-litellm.svg?style=flat-square&color=cb3837)](https://www.npmjs.com/package/opencode-plugin-litellm)
[![CI](https://img.shields.io/github/actions/workflow/status/yuseferi/opencode-litellm/ci.yml?style=flat-square&label=CI&logo=github)](https://github.com/yuseferi/opencode-litellm/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white)](./tsconfig.json)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen?style=flat-square)](./CONTRIBUTING.md)
[![Sponsor](https://img.shields.io/badge/sponsor-GitHub%20Sponsors-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/yuseferi)

Auto-detect a running LiteLLM proxy, pull every model from `/v1/models`, and register them in OpenCode.
**No model lists to hand-maintain. No restart loops. No surprises.**

<img src="https://raw.githubusercontent.com/yuseferi/opencode-litellm/main/assets/architecture.svg" alt="How opencode-litellm works: OpenCode registers discovered LiteLLM models through the provider API and refreshes its provider registry from a disk cache" width="100%" />

[Quickstart](#-quickstart) · [Features](#-features) · [Configuration](#%EF%B8%8F-configuration) · [How it works](#-how-it-works) · [Requirements](#-requirements) · [FAQ](#-faq) · [Contributing](./CONTRIBUTING.md) · [Sponsor](#-sponsor)

**Enjoying the plugin? [⭐ Star the repo](https://github.com/yuseferi/opencode-litellm)** — stars are how other OpenCode users find it.

</div>

> **npm package:** `opencode-plugin-litellm` &nbsp;·&nbsp; **GitHub repo:** `yuseferi/opencode-litellm`
> The unscoped `opencode-litellm` npm name was already taken by another author.

> **⚠️ OpenCode 1 support is deprecated:** The legacy V1 `server()` entrypoint
> (OpenCode **1.18.29+**) is deprecated and will be removed in the next major
> release (`2.0`). OpenCode 1 users who still need it should install and pin the
> 1.x line — for example `opencode-plugin-litellm@1` (or their last known-good
> 1.x version) — because new releases in 2.x will require OpenCode 2.x. The 1.x
> line remains available for existing users, but receives no new features and is
> not a target for the OpenCode 2 hooks, commands, status tool or TUI panel.
> New deployments should use OpenCode 2.x.

> **✅ OpenCode V2 support:** OpenCode **2.0.14+** uses native
> `Plugin.define`, provider-registry model discovery, and in-process refresh.
> Session-hook features (`routingTags`, response telemetry, `/litellm-*`
> commands and the `litellm_status` tool) require a current OpenCode 2.x host
> with those plugin APIs (tested with **2.6.7**). The OpenCode **1.18.29+**
> legacy `server()` entrypoint remains for existing V1 users but is deprecated.

---

## ✨ Why this plugin?

Maintaining a `models` block in `opencode.json` for every model your LiteLLM proxy exposes is a chore — every new entry in your `model_list` means a config edit, a restart, and a context-switch.

`opencode-litellm` removes that loop entirely. It queries your LiteLLM proxy during plugin setup and registers discovered models with OpenCode's provider registry. New models are refreshed in-process through the V2 provider API; the deprecated V1 legacy path keeps its config-hook behavior.

## 🚀 Quickstart

Install the plugin from the CLI and configure the shared background service.
If your OpenCode 2 executable is named `opencode2`, use it in place of
`opencode` below.

```bash
opencode plugin add opencode-plugin-litellm
opencode service set env LITELLM_BASE_URL https://litellm.internal.example.com/v1
opencode service set env LITELLM_API_KEY YOUR_API_KEY
```

Then open OpenCode and select a discovered model under `litellm/...`.

For a local LiteLLM proxy on port 4000, the base URL can be omitted and the
plugin will detect it automatically. The [configuration section](#%EF%B8%8F-configuration)
also shows how to configure a provider directly in `opencode.json`.

On OpenCode V2, you can pair this with [Model Orchestrator](https://github.com/yuseferi/opencode-model-orchestrator):
keep your main model and route routine subagent work to lower-cost models already discovered through LiteLLM.

## 🎯 Features

| | |
|---|---|
| 🔍 **Auto-detection** | Probes `localhost:4000`, `:8000`, `:8080` and adopts the first responsive proxy. |
| 📡 **Dynamic discovery** | Queries `/v1/models` so your OpenCode model picker always reflects your live `model_list`. |
| ⚡ **Stale-while-revalidate** | A warm disk cache supplies models without a network request. New sessions trigger a background refresh, and cache entries expire after 7 days. |
| 🏷️ **Smart formatting** | Uses LiteLLM's `model_info.display_name` when set; otherwise turns `anthropic/claude-3-5-sonnet` into `Claude 3.5 Sonnet` in the picker — handles versions, sizes, quantizations, and brand-cased names like `gpt-4o`. Set `formatModelNames: false` to keep the raw LiteLLM ids instead. |
| 🧠 **Modality-aware** | Enriches `/v1/models` entries with `/v1/model/info` (`mode`, token limits, capability flags) and hides embedding / image / audio models from the picker. Declares `temperature` support only for models whose `supported_openai_params` lists it, so OpenCode applies (and the user can set) a sampling temperature on exactly those models. |
| 💵 **Real pricing** | Maps `input_cost_per_token` / `output_cost_per_token` (and cache read/write costs) from `/v1/model/info` into OpenCode's `cost` field, so the picker and `/cost` show what the proxy actually bills instead of `$0.00`. Models LiteLLM has no price for are left unpriced, not falsely marked free. |
| 🧩 **Reasoning-effort variants** | When LiteLLM reports per-model effort support (`supports_low_reasoning_effort`, …), the plugin surfaces each level as a picker variant automatically. |
| 🧭 **Responses-API routing** | Models LiteLLM reports with `mode: "responses"` are invoked through `/v1/responses` instead of `/v1/chat/completions`, with no extra configuration. OpenCode 2 overrides the runtime package per model; OpenCode 1 gets a `<provider>-responses` sibling. |
| 🔐 **Auth-aware** | Honours `providers.litellm.settings.apiKey`, the OpenCode `/connect` credential — the connection filed for the provider on OpenCode 2, `auth.json` on OpenCode 1 — and `LITELLM_API_KEY` / `LITELLM_MASTER_KEY` on both the V1 server path and the OpenCode 2 plugin host; on OpenCode 2 a **LiteLLM** entry in the connect-provider dialog (key plus optional base URL) connects a gateway entirely from the web UI. A saved credential beats the environment key. |
| 🪪 **Single sign-on** | Signs in through LiteLLM SSO (CLI-auth PKCE, CLI SSO, or a token pasted from the LiteLLM UI) or directly with an OpenID Connect identity provider, from the connect dialog of OpenCode 1 and 2, their Desktop apps, or `opencode auth login`. The token is sent with every request and refreshed automatically when the sign-in provider issued a refresh token; otherwise reconnect when it expires. |
| 🌐 **Gateway-friendly** | Supports provider `headers` (and the legacy `customHeaders` option) for proxies behind Cloudflare Access or other API gateways. |
| 🧩 **Splittable catalog** | `includeModels` / `excludeModels` (glob patterns) let one LiteLLM proxy be divided into several OpenCode providers — e.g. by naming prefix — without hand-maintaining a model list. |
| 🎚️ **Capability overrides** | `modelCapabilities` forces or retracts per-model capability flags (`supports_vision`, `supports_function_calling`, …) when `/v1/model/info` is unavailable or disagrees with your deployment. |
| 🗂️ **Split-host discovery** | `managementBaseURL`, `modelsEndpoint` and `modelInfoEndpoint` point discovery at a management API or catalog served from a different host than the model API — as a path or a full URL — and the health check, cache identity and both entrypoints follow. |
| 💾 **Prompt caching (OpenCode 2.0.28+)** | Chat models whose deployment accepts Anthropic `cache_control` markers are registered with `compatibility.cacheFormat: "anthropic"`, so OpenCode 2 places cache breakpoints as it does for a native Anthropic provider. `modelCompatibility` corrects this per model. |
| 🏷️ **Routing tags & metadata (OpenCode 2)** | `routingTags` and `requestMetadata` attach LiteLLM `x-litellm-tags` and `x-litellm-spend-logs-metadata` headers per request, with `{provider_id}`, `{provider_name}`, `{model}`, `{agent}`, `{session_id}` and `{kind}` placeholders. `modelByKind` aliases the requested model for `title`, `compaction`, `generate` or `primary` requests. |
| 🧾 **Local response telemetry & retries (OpenCode 2)** | Reads LiteLLM's response cost, fallback, call-id and deployment headers locally in memory — no analytics or telemetry are sent anywhere. Proxy-side fallbacks are logged, `logResponseCost` optionally logs the billed cost, and `Retry-After` on 429/5xx responses is honored by the retry hook. |
| 🔄 **Manual refresh (OpenCode 2)** | The `/litellm-refresh` command re-discovers every owned provider immediately, bypassing the 5-minute background refresh throttle, and reloads the registry when the inventory changed. |
| 🩺 **Healthy-model filtering** | `healthyOnly: true` (or `LITELLM_HEALTHY_ONLY=true`) asks LiteLLM for `/v1/models?healthy_only=true`, hiding aliases whose deployments are all unhealthy without falling back to the unfiltered info list. |
| 🩺 **Health & spend status (OpenCode 2)** | `/litellm-status` and the opt-in `litellm_status` tool report each provider's readiness (`/health/readiness`, falling back to the models endpoint while withholding sign-in tokens from cross-origin hosts), model count, key spend/budget (with remaining budget) from `/key/info`, and observed per-model response cost/fallback stats since startup. URL credentials and sensitive query parameters are redacted, and API keys are never printed. |
| 🖥️ **TUI status panel (OpenCode 2 CLI)** | The TUI plugin adds **LiteLLM: Show status** (also `/litellm-panel`) with a visible health/spend dialog, plus **LiteLLM: Refresh models**. `/litellm-status` and `/litellm-refresh` also post their results into the session as synthetic messages so they are visible in TUI, Desktop and web clients. |
| ⏱️ **Bounded startup** | Health checks fail fast (3 s per probe); discovery fetches are capped at **15 s** (configurable via `LITELLM_REQUEST_TIMEOUT_MS`) for slow remote proxies. V2 model refresh runs in the background. |
| 📝 **OpenCode logging** | V1 logs go through OpenCode's log API; V2 logs use the V2 plugin host's console logging. |
| 🤝 **Non-destructive merge** | Only adds models you don't already have configured. Hand-curated entries are preserved verbatim. |
| 🔌 **OpenCode V2 (V1 deprecated)** | Supports OpenCode 2's native `Plugin.define`, provider transforms, event subscription, and live model refresh. The OpenCode 1.18.29+ legacy `server()` entrypoint remains for existing users but is deprecated and will be removed in a future major release. |
| 🔒 **TypeScript strict** | Strict-mode compiled, fully typed public API. |

## ⚙️ Configuration

On OpenCode 2, put plugin settings under `providers.<id>.settings` or plugin `options`; on the deprecated OpenCode 1 path they go under `provider.<id>.options`. OpenCode 2-only features are marked below.

**Jump to:** [Minimal config](#minimal-config-recommended) · [Explicit provider](#explicit-provider-custom-url-or-auth) · [OpenCode 1 (deprecated)](#opencode-11829-deprecated) · [Tuning Engines example](#example-governed-upstream-route-with-tuning-engines) · [Curating models](#overriding-or-curating-individual-models-optional) · [Reasoning variants](#reasoning-models-and-effort-variants) · [Responses API](#responses-api-models) · [Authentication](#authentication) · [Slow proxies](#slow-proxies-litellm_request_timeout_ms) · [Custom headers](#custom-headers-cloudflare-access-api-gateways) · [Split-host discovery](#separate-management-host-and-custom-endpoints) · [Healthy-only](#hiding-unhealthy-deployments-healthyonly) · [Splitting a proxy](#splitting-one-proxy-into-multiple-providers-includemodels--excludemodels) · [Capability flags](#correcting-capability-flags-modelcapabilities) · [Raw model ids](#keeping-raw-model-ids-in-the-picker-formatmodelnames) · [Name templates](#naming-models-per-provider-modelnametemplate) · [Prompt caching](#prompt-caching-modelcompatibility) · [Routing & model aliases](#routing-tags-metadata-and-per-kind-models-opencode-2) · [Health & status](#health-spend-and-status-opencode-2)

### Settings reference

| Setting | Type / default | Scope | What it does |
|---|---|---|---|
| `baseURL` | URL; auto-detects `localhost:4000`, `:8000`, `:8080` | Both | Proxy URL. Explicit settings beat the `/connect` dialog, `LITELLM_BASE_URL`, and auto-detection. |
| `apiKey` | string; connection credential or `LITELLM_API_KEY` / `LITELLM_MASTER_KEY` fallback | Both | Proxy API key. Explicit settings beat saved credentials, which beat environment variables. |
| `headers` / `customHeaders` | string map; none | Both | Extra headers for every request (`headers` is provider-level; `customHeaders` is the legacy alias). |
| `managementBaseURL` | URL; `baseURL` | Both | Separate host for `/v1/model/info`; `LITELLM_MANAGEMENT_BASE_URL` fallback. |
| `modelsEndpoint` | path or absolute URL; `/v1/models` | Both | Override the model-list endpoint; `LITELLM_MODELS_ENDPOINT` fallback. |
| `modelInfoEndpoint` | path or absolute URL; `/v1/model/info` | Both | Override the model-info endpoint; `LITELLM_MODEL_INFO_ENDPOINT` fallback. |
| `requestTimeoutMs` | positive integer ms; `15000` | Both | Discovery fetch timeout; `LITELLM_REQUEST_TIMEOUT_MS` fallback; discovery-only. |
| `healthyOnly` | boolean; `false` | Both | Requests `/v1/models?healthy_only=true` so deployments with no healthy backing model are hidden; `LITELLM_HEALTHY_ONLY=true` fallback; part of cache identity. |
| `includeModels` / `excludeModels` | string[] glob patterns; none | Both | Split one proxy into several providers; `excludeModels` wins; part of cache identity. |
| `modelCapabilities` | map of per-model boolean flags; none | Both | Force or retract capability flags; part of cache identity. |
| `formatModelNames` | boolean; `true` | Both | `false` keeps raw LiteLLM ids in the picker; part of cache identity. |
| `modelNameTemplate` | string; built-in formatting | Both | Template for picker names (`{name}`, `{provider_id}`, `{provider_name}`, …); part of cache identity. |
| `modelCompatibility` | map of `cacheFormat` overrides (`"anthropic"`, `"alibaba"`, `null`); inferred | OpenCode 2 | Correct prompt-caching compatibility per model. |
| `routingTags` | string[] or comma-separated string; none | OpenCode 2 | Sends `x-litellm-tags`; supports placeholders; values are percent-encoded. |
| `requestMetadata` | string map; none | OpenCode 2 | Sends `x-litellm-spend-logs-metadata`; supports placeholders; non-ASCII is `\uXXXX`-escaped. |
| `modelByKind` | map of `primary` / `compaction` / `title` / `generate` to model alias; none | OpenCode 2 | Rewrites the request model for matching request kinds. |
| `logResponseCost` | boolean; `false` | OpenCode 2 | Logs LiteLLM's `x-litellm-response-cost` per response. |
| `statusTool` | boolean; `false` | OpenCode 2 plugin option / `LITELLM_STATUS_TOOL=true` | Registers the opt-in `litellm_status` agent tool. |

> OpenCode 1 support is deprecated. Settings marked **Both** continue to work on V1 in the 1.x line, but new features target OpenCode 2 only.

### Minimal config (recommended)

Point at your LiteLLM proxy — the plugin discovers all models automatically:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-plugin-litellm@latest"],
  "providers": {
    "litellm": {
      "name": "LiteLLM (proxy)",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://localhost:4000/v1"
      }
    }
  }
}
```

### Explicit provider (custom URL or auth)

You **do not need to list any models** — the plugin still discovers them from `/v1/models` automatically. Use this form only when you need to point at a non-default URL or pass an API key:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-plugin-litellm@latest"],
  "providers": {
    "litellm": {
      "name": "LiteLLM (proxy)",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://litellm.internal.example.com/v1",
        "apiKey": "{env:LITELLM_API_KEY}"
      }
    }
  }
}
```

That's the whole config — every model in your LiteLLM `model_list` will appear in the picker.

An explicit `settings.baseURL` in a LiteLLM provider takes precedence over
`LITELLM_BASE_URL`. If neither is set, the plugin checks the usual local ports.

### OpenCode 1.18.29+ (deprecated)

> **Deprecated:** OpenCode 1 support is in maintenance-only mode and will be removed in the next major release (`2.0`). If you need OpenCode 1, pin the 1.x line (for example `opencode-plugin-litellm@1` or your last known-good 1.x version); 2.x releases will require OpenCode 2.x. Existing installations can keep using the legacy `server()` entrypoint in 1.x, but new features are OpenCode 2 only.

The package also exposes the V1 server entrypoint for older OpenCode 1
installations. Keep the V1 `plugin` / `provider` configuration shape:

```jsonc
{
  "plugin": ["opencode-plugin-litellm@latest"],
  "provider": {
    "litellm": {
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://localhost:4000/v1"
      }
    }
  }
}
```

### Example: governed upstream route with Tuning Engines

If your team routes model traffic through Tuning Engines for policy, traces,
approvals, and usage visibility, add it as an OpenAI-compatible upstream in
your LiteLLM config. The plugin will discover the alias from LiteLLM just like
any other `model_list` entry:

```yaml
model_list:
  - model_name: te-gpt-5.4-mini
    litellm_params:
      model: openai/gpt-5.4-mini
      api_key: os.environ/TUNING_ENGINES_API_KEY
      api_base: https://api.tuningengines.com/v1
```

Then expose the key to LiteLLM and keep your OpenCode config pointed at the
same LiteLLM proxy:

```bash
export TUNING_ENGINES_API_KEY=sk-te-...
litellm --config config.yaml --port 4000
opencode
```

OpenCode and this plugin still own model discovery and picker wiring. Tuning
Engines sits on the upstream model route as the governed control plane.

### Overriding or curating individual models (optional)

If you want to rename a model in the picker or otherwise hand-curate metadata, add it under `models`. The plugin preserves your entries and only injects discovered models whose key isn't already defined:

```jsonc
{
  "providers": {
    "litellm": {
      "settings": {
        "baseURL": "http://litellm.internal.example.com/v1",
        "apiKey": "{env:LITELLM_API_KEY}"
      },
      "models": {
        "openai/gpt-4o": {
          "name": "GPT-4o (curated)"
        }
      }
    }
  }
}
```

Here, `openai/gpt-4o` keeps your custom name; every other model from the proxy is still discovered and added automatically.

### Reasoning models and effort variants

All discovered models register under your single LiteLLM provider, and models
LiteLLM reports with `mode: "responses"` are invoked through the OpenAI
Responses API (`/v1/responses`) instead of `/v1/chat/completions`. See
[Responses API models](#responses-api-models) for how that routing is applied
on each OpenCode version.

If LiteLLM reports per-model reasoning-effort support, the plugin automatically
surfaces it as OpenCode variants. Explicit `reasoning_effort_levels` (or
`supports_reasoning_efforts`) lists take precedence, including empty lists.
Otherwise, per-level `supports_*_reasoning_effort` flags enable discovery:
`low`, `medium`, and `high` are included unless explicitly disabled, while
optional levels such as `none`, `minimal`, `xhigh`, and `max` require an explicit
`true`. This handles sparse metadata such as GPT-6 Astra's `xhigh`/`max` flags
without losing its baseline levels. No levels are inferred from
`supports_reasoning: true` alone, or from negative-only effort flags when
reasoning support is unknown. Inferred variants are also suppressed when
`supported_openai_params` lists neither `reasoning_effort` nor `reasoning`.
Metadata is read from `model_info`, falling back to `litellm_params` for
missing/null values.

When explicit effort lists are absent, known GPT-5 Pro restrictions also apply:
GPT-5 Pro is limited to `high`, and GPT-5.2 Pro / GPT-5.4 Pro to `medium`, `high`,
and explicitly supported `xhigh`. These restrictions use the upstream model key
or `litellm_params.model`, including provider prefixes and dated snapshots, so
deployment aliases work too. An explicit effort list can override this fallback.

Each variant sets `reasoningEffort` to the reported level, so you can switch
between effort levels from the model picker without hand-curating every entry.

> **Note**: OpenAI's reasoning-tier models (gpt-5, o1, o3, o4) reject
> requests that combine `reasoning_effort` with function tools on
> `/v1/chat/completions`. When LiteLLM reports such a model with
> `mode: "responses"` the plugin routes it to `/v1/responses` automatically;
> otherwise reach it without `reasoningEffort`. See the FAQ entry below.

On OpenCode 2, models whose effective package is `@opencode/ai/providers/anthropic`
or `@opencode/ai/providers/anthropic-compatible` get the same levels in the
shape that runtime reads, `{ thinking: { type: "adaptive", display: "summarized" }, effort }`,
for models LiteLLM reports with `supports_adaptive_thinking`, with `none`
becoming `thinking: { type: "disabled" }` (dropped when `thinking_always_on`).
Models without adaptive thinking get no variants on those packages, since
`reasoningEffort` would be ignored there. To reach Claude over the proxy's
`/v1/messages` while the rest of the catalog keeps its usual transport, split it
with [`includeModels`/`excludeModels`](#splitting-one-proxy-into-multiple-providers-includemodels--excludemodels):

```jsonc
{
  "providers": {
    "litellm": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://localhost:4000/v1", "excludeModels": ["*claude*"] }
    },
    "litellm-claude": {
      "package": "@opencode/ai/providers/anthropic-compatible",
      "settings": { "baseURL": "http://localhost:4000/v1", "includeModels": ["*claude*"] }
    }
  }
}
```

### Responses API models

LiteLLM reports `mode` per model on `/v1/model/info` (the plugin fetches it
alongside `/v1/models`). When a model's `mode` is `responses`, the plugin routes
that model to `/v1/responses` instead of `/v1/chat/completions`. Only the
reported `mode` is used; the plugin does not guess from the model id, so an alias
that merely looks like a reasoning model stays on the transport LiteLLM actually
serves it from.

`mode` comes from LiteLLM's model cost map / the model's configured mode, not
from `use_responses_api`. If a model you expect to be routed isn't, check
`GET /v1/model/info` and confirm its `model_info.mode` is `responses` for the
deployment the proxy exposes under that id.

The routing is applied without any extra configuration, and it differs by
OpenCode version because the two versions pick a runtime package differently:

- **OpenCode 2** chooses the runtime per model. A Responses model keeps its
  provider id and simply overrides the package to
  `@opencode/ai/providers/openai/responses`. Chat models are untouched, and no
  additional provider appears.
- **OpenCode 1** chooses the runtime per provider, so the plugin adds a sibling
  provider named `<provider>-responses` (for the default `litellm` provider,
  `litellm-responses`) using the `@ai-sdk/openai` package, which defaults to the
  Responses API. It reuses the same endpoint, credentials, and custom headers,
  and is created only when at least one model needs it.

Because the OpenCode 1 sibling occupies the `-responses` id suffix, the plugin
does not manage any provider whose id ends with `-responses`; pick a different
name if you want the plugin to discover models into a provider of your own.
Selecting a Responses model on OpenCode 1 therefore means picking
`<provider>-responses/<model>` rather than `<provider>/<model>`.

> **Upgrading on OpenCode 1 (model-id change).** Before this routing existed, a
> Responses-tier model was reachable as `<provider>/<model>` (over Chat
> Completions). It now lives under `<provider>-responses/<model>`. Any saved
> session, agent, or `opencode.json` reference that hard-codes the old
> `<provider>/<model>` id needs to be repointed, or it will fail to resolve.
> OpenCode 2 is unaffected — the model keeps its provider id.

> **Hand-curated models on OpenCode 1.** OpenCode 1 chooses the runtime per
> provider, so routing a model to the Responses API means putting it in the
> `<provider>-responses` provider. The plugin only relocates models it
> discovered itself; entries you hand-defined under the chat provider keep
> their place and stay on Chat Completions. To route a hand-defined model
> through the Responses API on OpenCode 1, define it under the
> `<provider>-responses` provider (or omit it and let discovery add it).
> OpenCode 2 needs no relocation because it overrides the runtime per model, so
> the same model keeps its provider id either way.

### Authentication

If your LiteLLM proxy requires a master key, expose it via any of these approaches:

| Method | Example |
|---|---|
| Web UI / `/connect` | Run `/connect` (or use the Desktop providers view), pick **LiteLLM**, paste the key, and optionally fill in the base URL and provider id |
| Single sign-on | `/connect` (or the Desktop providers view) → **LiteLLM** → **LiteLLM SSO** or **Identity provider (OIDC)**; see [Single sign-on](#single-sign-on) |
| Env var (base URL) | `LITELLM_BASE_URL=https://litellm.internal.example.com/v1` |
| Env var | `export LITELLM_API_KEY=sk-...` |
| Env var (alias) | `export LITELLM_MASTER_KEY=sk-...` |
| Config | `"settings": { "apiKey": "{env:LITELLM_API_KEY}" }` |

The env var path lets you commit `opencode.json` without leaking secrets. `/connect` credentials are read from wherever OpenCode keeps them — the provider's connection on OpenCode 2, and OpenCode's auth store (`~/.local/share/opencode/auth.json`) on OpenCode 1 and on 2.x boxes that still write it — and applied to health checks, model discovery, and completion-time requests on BOTH OpenCode 1 and OpenCode 2. On OpenCode 2, a credential saved through `/connect` is a first-class integration connection: the plugin registers the **LiteLLM** integration with an API-key form, uses the stored key for discovery, and lets OpenCode inject it into completion requests — the key never appears in `opencode.json` or provider settings. A config-defined provider keeps its key on an integration named after its own id, so a `litellm-team-a` provider uses the key connected for `litellm-team-a` and falls back to the plugin's `litellm` integration only when that one has no connection. A credential the user saves in the box (the active connection or the auth-store entry) wins over `LITELLM_API_KEY` / `LITELLM_MASTER_KEY`; the environment is a box-level fallback, never an override of a saved key.

#### Web UI connect (OpenCode 2)

With no configuration at all, `/connect` → **LiteLLM** is enough:

1. Enter the API key when prompted.
2. Optionally fill the form: **Base URL** (e.g. `https://llm.example.com/v1`) and **Provider ID** (defaults to `litellm`; pick a different id when your config already defines a `litellm` provider, so the connected gateway gets its own entry). Reconnecting with a different id moves the gateway to that provider.
3. Models appear in the picker without editing `opencode.json` or restarting.

Precedence when several sources are configured: explicit provider/plugin settings always win. For the key, a credential saved in the box (the active connection or the `/connect` entry) beats the environment (`LITELLM_API_KEY`/`LITELLM_MASTER_KEY`), which is only a fallback; for the base URL, the dialog answer beats `LITELLM_BASE_URL` and local port auto-detection. A provider defined in `opencode.json` (without its own key) picks the saved credential up on the next start, while providers created from the dialog update immediately — reconnecting re-points them in place, including a changed base URL or provider id.

#### Single sign-on

The **LiteLLM** entry in `/connect` also offers two browser sign-ins. Automatic sign-in uses a temporary `http://127.0.0.1` callback by default. The browser then needs access to the OpenCode server’s loopback listener. The proxy needs an `https` base URL (plain `http` only on a loopback host). On OpenCode 2, OpenCode stores the session as a credential of the integration, refreshes it, and injects it into requests, as it does with a connected key; OpenCode 1 differences are [below](#opencode-1-deprecated).

**LiteLLM SSO** signs in through the proxy. Leave **Base URL** empty to use the configured provider's URL, the current sign-in's proxy, or `LITELLM_BASE_URL`. A URL that differs from the configured one is refused, because explicit configuration wins in discovery and the token would go to a proxy that did not issue it. The plugin uses the newest flow the proxy offers:

1. **CLI-auth contract** (`/.well-known/litellm-cli-auth`): authorization code + PKCE (`S256`) with a dynamically registered client. Advertised endpoints must stay on the proxy's origin, and these requests do not follow redirects. Access and refresh tokens rotate automatically; a temporary token-endpoint failure (network, 429, 5xx) keeps the current token until it actually expires.
2. **CLI SSO** (`/sso/cli/start`, when the discovery path serves no contract the plugin speaks: a 404, an access gateway's 401 or 403, a page from a catch-all route, or another contract version): confirm the code OpenCode shows in the browser. When your account belongs to several teams, LiteLLM asks for one; the sign-in then fails with the list of teams, so connect again with the team's ID or alias as **Team**. The token lasts as long as the proxy reports (24 hours on proxies that report nothing), then you connect again.
3. **UI token** (when `/sso/cli/start` answers with another error, such as 404 or 405 on older proxies, or 401 or 403 from an access gateway): sign in on the page OpenCode opens and paste the token from the LiteLLM UI as the code. The plugin exchanges it for a virtual key through `/key/generate`, and uses the token itself when the proxy cannot mint one: 403 (no key-generation rights), 404, or 500 (no database). Any other answer, such as 401 for an expired token, fails the sign-in.

A rate limit (429) or server error (5xx) at discovery or `/sso/cli/start` fails the sign-in instead of falling back to an older flow, so trying again can still reach the newer one.

**Identity provider (OIDC)** signs in with your identity provider directly, for proxies running LiteLLM JWT auth (`enable_jwt_auth`) that trust its issuer and accept the client ID as an audience. Enter the `https` issuer URL, a public client ID (no secret) registered for authorization code + PKCE with the redirect `http://127.0.0.1:<port>/callback`, the scopes (default `openid`; some identity providers only issue a refresh token with `offline_access`), and, for identity providers that only accept exact redirect URIs, the ports to try. The `id_token` is the bearer token: the plugin checks its issuer, audience, authorized party, subject, expiry, and nonce, and the proxy verifies its signature. Signing in sends nothing to the proxy, and identity provider requests never carry custom headers.

For **direct OIDC** with remote OpenCode, register an HTTPS redirect such as `https://callback.example.com/oauth/finish` at the identity provider. Set up an HTTPS forward that sends the same path and query to the OpenCode server’s local HTTP listener. In OpenCode 1, select **Forwarded HTTPS callback** under **Redirect method**. In OpenCode 2, fill **Forwarded HTTPS redirect URI** and **Forwarded callback local port**, and leave **Redirect ports** empty. For a forward to port `18080`, enter `18080` as the local port regardless of the public URL’s port. The listener binds to `127.0.0.1` by default. Choose `0.0.0.0` only when the forward connects through a container or network interface. LiteLLM's own CLI-auth sign-in continues to use its loopback callback.

A sign-in's token only goes to the proxy it is for. Without a configured base URL, the plugin uses the proxy the sign-in came from; a base URL configured for another proxy turns the sign-in off, with a warning in the log. A sign-in that names no proxy, such as an OIDC sign-in with an empty **Base URL**, uses the configured base URL or `LITELLM_BASE_URL`; the plugin does not probe local ports for it, because whatever answered there would get the token. A management host on another origin is covered too: see [Separate management host and custom endpoints](#separate-management-host-and-custom-endpoints). On OpenCode 2 this covers the plugin's own requests, but OpenCode itself pairs the provider whose id is `litellm` with the **LiteLLM** connection and sends that connection's token with the provider's requests. After pointing `litellm` at another proxy, connect again to that proxy, or disconnect.

Disconnecting removes the local credential only; it does not revoke the session on the proxy or the identity provider.

If a sign-in fails before the browser opens (no proxy URL, a plain `http` URL, an unreachable proxy or identity provider, an invalid OIDC field), OpenCode shows only a generic error, such as "Unknown error" in the Desktop app: OpenCode drops the message of an error a plugin raises at that step. The reason is in OpenCode's log. Errors after the browser step, such as the team list, are shown.

##### OpenCode 1 (deprecated)

OpenCode 1 lists the sign-ins under the `litellm` provider, in `/connect`, its Desktop app's providers view, and `opencode auth login`. The answers that can be left out sit behind a choice instead of an empty field, since the Desktop app cannot submit one: the proxy (**Configured or previous proxy** or **Another URL…**), the team, the scopes, and the redirect ports. Without a configured or previous proxy, pick **Another URL…**.

- **First sign-in:** run `opencode auth login -p litellm`. OpenCode 1 lists a provider in `/connect` and the Desktop app only once it has models, and the proxy hides them until you sign in. After that, reconnect from either; the model list stays cached for the sign-in, so LiteLLM keeps appearing even after the session ends.
- The session lives in OpenCode 1's `auth.json` like any login (the sign-in's details in `accountId`, the only field OpenCode 1 keeps). The plugin refreshes it shortly before it expires, sends the current token with every request (including the `-responses` sibling), and saves rotated tokens back; when another OpenCode process sharing the file refreshed first, it uses that one.
- A configured `apiKey` still wins over a sign-in, and a sign-in wins over `LITELLM_API_KEY` / `LITELLM_MASTER_KEY`, even once it expired: requests then ask you to connect again.
- Only the default `litellm` provider id can sign in: OpenCode 1 gives a plugin one auth entry. OpenCode 2 imports OpenCode 1 logins under a method this plugin does not claim, so connect again after upgrading.

The discovered model list is cached per credential: a short hash of the effective key (never the raw key) is part of every cache entry's key, so when the selected credential changes the next discovery starts fresh instead of serving another credential's model list. A sign-in is keyed by its credential id instead, because its access token rotates on every refresh. A `credential.switched` event also recomputes the effective key and reloads the provider registry when it changed — including the first credential saved after setup.

### Slow proxies (`LITELLM_REQUEST_TIMEOUT_MS`)

Each discovery request (`/v1/models`, `/v1/model/info`) is capped at 15 s by default. Proxies with many database-defined models — or a gateway in front of LiteLLM — can legitimately take longer. Raise the budget with:

```bash
export LITELLM_REQUEST_TIMEOUT_MS=60000
```

The overall discovery cap scales with it (max of 20 s and the request timeout + 5 s), so a slow proxy never blocks startup indefinitely but isn't cut off mid-flight either. Invalid values fall back to the default.

To set the timeout for one provider instead of globally, put `requestTimeoutMs` in its options (OpenCode 1) or settings (OpenCode 2):

```jsonc
{
  "provider": {
    "litellm": {
      "options": { "baseURL": "https://llm.example.com/v1", "requestTimeoutMs": 60000 }
    }
  }
}
```

The setting wins over `LITELLM_REQUEST_TIMEOUT_MS`, which wins over the 15 s default. It is discovery-only: it is not sent as a request option and does not change the cache key. Values must be positive integers no larger than 2147478647 ms so the timers stay in range; larger or invalid values fall back to `LITELLM_REQUEST_TIMEOUT_MS`, then the default.

### Custom headers (Cloudflare Access, API gateways)

If your LiteLLM proxy is behind Cloudflare Access or another gateway that requires extra HTTP headers, use the provider's `headers` map:

```jsonc
{
  "providers": {
    "litellm": {
      "settings": {
        "baseURL": "https://litellm.internal.example.com/v1",
        "apiKey": "{env:LITELLM_API_KEY}"
      },
      "headers": {
        "CF-Access-Client-Id": "{env:CF_ACCESS_CLIENT_ID}",
        "CF-Access-Client-Secret": "{env:CF_ACCESS_CLIENT_SECRET}"
      }
    }
  }
}
```

These headers are included in every discovery request the plugin makes — the health probe, `/v1/models` and `/v1/model/info`, including a request to a `managementBaseURL` on another host. That is the point for a gateway in front of your own proxy, but don't reuse a token that is bound to one host when discovery points at another. To obtain a Cloudflare Access Service Token, follow the [Cloudflare docs](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/).

### Separate management host and custom endpoints

Some deployments serve the OpenAI-compatible API and the management API (`/v1/model/info`) from different hosts. Without the info response the plugin only sees bare model ids, so reasoning effort variants and capability flags are missing. Point discovery at the right places:

```jsonc
{
  "providers": {
    "litellm": {
      "settings": {
        "baseURL": "https://llm.example.com/v1",
        "managementBaseURL": "https://management.llm.example.com",
        "modelsEndpoint": "/v1/models",        // optional
        "modelInfoEndpoint": "/v1/model/info"  // optional
      }
    }
  }
}
```

On OpenCode 1, the same keys go under `provider.<id>.options` instead. The three settings are the plugin's own and are stripped before the provider is handed to the runtime package on either version.

| Setting | Env fallback | Default |
|---|---|---|
| `managementBaseURL` | `LITELLM_MANAGEMENT_BASE_URL` | `baseURL` |
| `modelsEndpoint` | `LITELLM_MODELS_ENDPOINT` | `/v1/models` |
| `modelInfoEndpoint` | `LITELLM_MODEL_INFO_ENDPOINT` | `/v1/model/info` |

- If the models endpoint fails or answers with an empty list, but the info endpoint answers, the model list is built from the info response (display names included).
- The health check falls back to the info endpoint on the management host.
- `modelsEndpoint` / `modelInfoEndpoint` accept a path (`/v1/models`) or a full URL (`https://catalog.example.com/v1/models`) when discovery is served from a host the base URL cannot address.
- A LiteLLM **sign-in** (SSO/OIDC) token is only sent to the origin that issued it. When `managementBaseURL` — or an absolute `modelInfoEndpoint` — is on a different origin than `baseURL`, the info request goes out without the token: the model list still arrives, but capability metadata from that host does not. An API key (`apiKey` / `LITELLM_API_KEY`) is the operator's own and is still sent to the management host.
- Changing any of these starts a fresh discovery on the next start.

### Hiding unhealthy deployments (`healthyOnly`)

LiteLLM's models endpoint accepts `healthy_only=true`, which omits model aliases whose backing deployments are all unhealthy (LiteLLM's background health checks). Enable it per provider or globally:

```jsonc
{
  "providers": {
    "litellm": {
      "settings": {
        "baseURL": "http://localhost:4000/v1",
        "healthyOnly": true
      }
    }
  }
}
```

- On OpenCode 1 put `healthyOnly` under `provider.litellm.options`; the env fallback is `LITELLM_HEALTHY_ONLY=true`.
- It applies to both V1 and V2 discovery and is part of the cache identity, so toggling it starts a fresh discovery. Unlike the normal fallback path, an empty filtered `/v1/models` response is not replaced by the unfiltered `/v1/model/info` list — if no model is healthy, the plugin logs a warning instead of surfacing unhealthy ones.
- `healthyOnly` is discovery-only and is stripped from outgoing request bodies.

### Splitting one proxy into multiple providers (`includeModels` / `excludeModels`)

If your LiteLLM catalog mixes naming conventions from different teams or environments (e.g. `prod/*` and `staging/*`), you can point two OpenCode providers at the *same* proxy and have each one surface only its slice:

```jsonc
{
  "providers": {
    "litellm": {
      "name": "Prod",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://localhost:4000/v1",
        "includeModels": ["prod/*"]
      }
    },
    "litellm-staging": {
      "name": "Staging",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://localhost:4000/v1",
        "includeModels": ["staging/*"],
        "excludeModels": ["staging/*-canary"]
      }
    }
  }
}
```

- `includeModels` is evaluated first — only ids matching at least one pattern are kept. Omit it to keep everything.
- `excludeModels` is evaluated after and always wins, even over `includeModels`.
- Patterns support only `*` (any run of characters); everything else is matched literally, so dots in ids like `gpt-4.1` need no escaping.
- Filtering happens before the on-disk cache is written, so each provider's cached view respects its own filters.
- Provider IDs beginning with `litellm-` are recognized automatically. Add `settings.litellm: true` to mark a provider with another ID.

### Correcting capability flags (`modelCapabilities`)

Model classification (tool-call badge, attachments, reasoning, input modalities) leans on the capability flags LiteLLM reports via `/v1/model/info`. If your proxy doesn't expose that endpoint, or reports a flag that doesn't match your deployment, override flags per model id:

```jsonc
{
  "providers": {
    "litellm": {
      "settings": {
        "baseURL": "http://localhost:4000/v1",
        "modelCapabilities": {
          "te-gpt-5.4-mini": { "supports_function_calling": true },
          "openai/gpt-4o": { "supports_vision": false }
        }
      }
    }
  }
}
```

- Overrides apply on top of whatever the proxy reports, with an explicit `false` winning — a flag the proxy never reported can be forced on just the same.
- Keys are exact model ids as they appear in `/v1/models` (not globs).
- Overridden flags flow into the picker exactly like natively reported ones, and the adjusted view is what gets persisted to the model cache.
- When `/v1/model/info` reports no modality flags, discovered chat models are registered as text-only. This avoids OpenCode's image-capable fallback for text-only deployments; set `supports_vision: true` explicitly for a route that has a working multimodal projector.
- Changing `modelCapabilities` (or `includeModels`/`excludeModels`) starts a fresh discovery on the next start — the cache is scoped by that config — so the picker reflects the new flags immediately.

### Keeping raw model ids in the picker (`formatModelNames`)

By default the plugin uses the name LiteLLM reports in `model_info.display_name` when it is set, and otherwise prettifies the id — `anthropic/claude-3-5-sonnet` shows up as `Claude 3.5 Sonnet`. If you'd rather see your LiteLLM `model_list` aliases verbatim (for example because your team refers to models by those exact names, or the formatter mangles an internal naming scheme), turn formatting off:

```jsonc
{
  "providers": {
    "litellm": {
      "settings": {
        "baseURL": "http://localhost:4000/v1",
        "formatModelNames": false
      }
    }
  }
}
```

- With formatting off, the display name becomes the exact model id as returned by `/v1/models` (provider prefix, version suffixes and all). Nothing else changes — ids, capability flags, pricing and filtering behave exactly as before.
- With formatting on, a valid `model_info.display_name` replaces the formatted id. Empty, whitespace-only and non-string values are ignored.
- An explicit `models.<id>.name` always wins; `formatModelNames: false` keeps the raw id even when `display_name` is set.
- Only a boolean `false` disables formatting; omitting the option or setting anything else keeps the default.
- Like the other options above, `formatModelNames` is part of the cache identity, so toggling it triggers a fresh discovery on the next start instead of serving previously cached names. A changed `display_name` is picked up by the existing background refresh (on OpenCode 1 it appears after the following start).
- To rename just a handful of models while keeping smart formatting for the rest, use the per-model `name` override described in [Overriding or curating individual models](#overriding-or-curating-individual-models-optional).

### Naming models per provider (`modelNameTemplate`)

Several providers can point at the same LiteLLM proxy with different keys. Every key then exposes the same model ids, so the picker shows identical names under each provider and there is no way to tell which key a model will use. `modelNameTemplate` wraps every discovered model's display name with that provider's context:

```jsonc
{
  "providers": {
    "litellm-team-a": {
      "name": "Team A",
      "settings": {
        "baseURL": "https://litellm.example.com/v1",
        "apiKey": "{env:KEY_A}",
        "modelNameTemplate": "{name} ({provider_name})"
      }
    },
    "litellm-team-b": {
      "name": "Team B",
      "settings": {
        "baseURL": "https://litellm.example.com/v1",
        "apiKey": "{env:KEY_B}",
        "modelNameTemplate": "[B] {name}"
      }
    }
  }
}
```

`Claude 3.5 Sonnet` shows up as `Claude 3.5 Sonnet (Team A)` under the first provider and `[B] Claude 3.5 Sonnet` under the second.

| Placeholder | Value |
| --- | --- |
| `{name}` | The display name the plugin resolved — LiteLLM's `display_name` when valid, otherwise the formatted id, or the raw id when `formatModelNames: false` |
| `{id}` | The model id exactly as `/v1/models` returned it |
| `{provider_id}` | The OpenCode provider id, for example `litellm-team-a` |
| `{provider_name}` | The provider's configured `name`, or its id when no name is set |

- The default is `{name}`, so omitting the setting changes nothing.
- An explicit `models.<id>.name` still wins and is never templated.
- Unknown placeholders are left as written, and substitution is single-pass: a placeholder that appears inside a resolved value stays literal.
- Non-string and empty values are ignored.
- On OpenCode 1, models that need the Responses API are served by a `<provider>-responses` sibling, so `{provider_id}` and `{provider_name}` resolve to that sibling for those models (for example `litellm-team-a-responses`).
- Like `formatModelNames`, the template is part of the cache identity — and so is the resolved provider name — so changing either starts a fresh discovery on the next start instead of serving previously cached names.
- Model ids, capability flags, pricing and filtering are unaffected.

### Prompt caching (`modelCompatibility`)

On OpenCode 2.0.28+ (earlier 2.x releases ignore the setting), the OpenAI-compatible Chat Completions runtime only places Anthropic-style `cache_control` breakpoints when a model declares `compatibility.cacheFormat: "anthropic"`. The plugin sets that for every discovered Chat Completions model whose `/v1/model/info` entry lists `cache_control` under `supported_openai_params` — which LiteLLM reports for Anthropic and Vertex AI Anthropic deployments — so prompt caching keeps working for Claude behind the proxy. Only the Chat Completions runtimes read this setting: the Anthropic Messages runtime adds its own cache breakpoints, and the Responses runtimes do not use it, so models on those packages are left alone.

To correct the inference per model id, set `cacheFormat` to `"anthropic"`, `"alibaba"`, or `null` to remove it:

```jsonc
{
  "providers": {
    "litellm": {
      "settings": {
        "baseURL": "http://localhost:4000/v1",
        "modelCompatibility": {
          "bedrock/claude-sonnet-4": { "cacheFormat": "anthropic" },
          "gateway/claude-opus": { "cacheFormat": null }
        }
      }
    }
  }
}
```

- Keys are exact model ids as they appear in `/v1/models` (not globs). Only `cacheFormat`, the one key the plugin sets, is accepted.
- OpenCode's own `providers.<id>.models.<model>.compatibility` is merged over the plugin's value, so it can add or change a key but not remove one the plugin inferred; that is what `null` here is for.
- Overrides are applied when models are registered, not during discovery, so changing them does not start a new discovery.
- Neither applies on OpenCode 1.

### Routing tags, metadata and per-kind models (OpenCode 2)

OpenCode 2 exposes `session.hook` events with the session, agent, model and request kind (`primary`, `compaction`, `title`, `generate`). The plugin uses them to add LiteLLM's governance headers and to route auxiliary requests to a cheaper alias:

```jsonc
{
  "providers": {
    "litellm": {
      "settings": {
        "baseURL": "http://localhost:4000/v1",
        "routingTags": ["opencode", "{provider_id}", "agent-{agent}"],
        "requestMetadata": {
          "session_id": "{session_id}",
          "agent": "{agent}",
          "request_kind": "{kind}"
        },
        "modelByKind": {
          "title": "gpt-4o-mini",
          "compaction": "gpt-4o-mini"
        },
        "logResponseCost": true
      }
    }
  }
}
```

- `routingTags` accepts a string array or a comma-separated string and is sent as `x-litellm-tags`. Rendered tags are percent-encoded (`encodeURIComponent`) so non-ASCII or comma-containing values remain valid header values. Existing tags from `headers`/`customHeaders` are preserved and merged without duplicates.
- `requestMetadata` is serialized as `x-litellm-spend-logs-metadata`; existing JSON metadata is merged, with these keys taking precedence. Non-ASCII characters are `\uXXXX`-escaped in the header and decode back to the original JSON values.
- Placeholders: `{provider_id}` / `{provider}` (provider id), `{provider_name}`, `{model}` (requested model id), `{agent}`, `{session_id}` and `{kind}`. Missing values expand to an empty string.
- `modelByKind` rewrites the request body's `model` field for matching request kinds to the given LiteLLM model alias. Leave a kind out to keep the original model. The requested model id in `{model}` stays the original one.
- `logResponseCost: true` logs LiteLLM's `x-litellm-response-cost` for each response. Proxy-side fallbacks (`x-litellm-attempted-fallbacks` / `x-litellm-fallback-reason`) are always logged, together with `x-litellm-call-id` and `x-litellm-model-id`.
- On 429/5xx responses carrying `Retry-After`, the plugin remembers the delay (bound to that response's status and request identity) and, when OpenCode already plans to retry the same failure, adjusts the retry delay to it (capped at 60 s) through the session `retry` hook. Explicit host refusals and other decisions are left untouched.
- Response stats are **local-only**: the plugin reads headers from responses OpenCode already receives, keeps counters in memory (they reset when OpenCode restarts), and writes optional lines to OpenCode's host log. It does not send analytics or telemetry to the plugin authors or any third party — nothing leaves your computer beyond the requests OpenCode already makes to your configured LiteLLM proxy.
- All four settings are plugin-only and stripped from outgoing request bodies. They apply on OpenCode 2; the OpenCode 1 path ignores them without leaking them into runtime options.
- `/litellm-refresh` forces discovery for every plugin-owned provider on demand and logs a per-provider outcome (`updated`, `unchanged`, `skipped` or `failed`). Results and errors go to the host log, like the background refresh.

### Health, spend and status (OpenCode 2)

`/litellm-status` logs a summary for every plugin-owned provider: readiness (probed via `GET /health/readiness`, or the configured models endpoint on older proxies without that route), model count, cache age, whether the provider is configured or auto-detected, spend/budget from `GET /key/info` (when a key is available), and response cost/fallback totals observed since the plugin started. Both status probes go only to your configured LiteLLM proxy; `/key/info` is read-only and never prints the key, and failures (e.g. 401 when using a master key or OAuth token instead of a virtual key) appear as `unavailable` with a hint without breaking the rest of the report. When models have served requests, the observed section also lists the top models by response count with their own cost/fallback totals.

To give the agent the same report inline, opt into the `litellm_status` tool — it is off by default so it adds no tool to other sessions. Its report is returned only to your local OpenCode session; the plugin sends it nowhere else:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-plugin-litellm@latest",
      "options": {
        "baseURL": "https://litellm.internal.example.com/v1",
        "statusTool": true
      }
    }
  ]
}
```

Or set `LITELLM_STATUS_TOOL=true`. The tool accepts optional `provider` (filter by id), `includeHealth`, and `includeUsage` booleans; probes are capped at 5 s each. The status command and tool are OpenCode 2 only; `statusTool` is stripped from provider request settings on both versions.

The package also exports a TUI part for OpenCode CLI: use the command palette **LiteLLM: Show status** (or type `/litellm-panel`) for a modal status dialog, and **LiteLLM: Refresh models** to run a refresh. The TUI plugin calls the server plugin over RPC (`./rpc`) so the dialog uses the authoritative report (connection-managed credentials, cache age and in-process telemetry) and refresh shows the server outcome; if RPC is unavailable it falls back to local provider settings. The server commands also post their outcome as a synthetic session message with `resume: false`, so `/litellm-status` and `/litellm-refresh` are visible in TUI, Desktop and web clients without starting an unsolicited model turn (host-log output is immediate; client delivery may appear at the next turn).

## 🔧 How it works

```mermaid
sequenceDiagram
    participant OC as OpenCode
    participant Plugin as opencode-litellm
    participant Cache as disk cache
    participant LL as LiteLLM proxy

    OC->>Plugin: Plugin.define.setup(ctx)
    alt providers.litellm configured
        Plugin->>Plugin: use configured baseURL
    else not configured
        Plugin->>LL: probe :4000, :8000, :8080 (GET /v1/models, 3 s fail-fast)
        LL-->>Plugin: 200 OK on one
        Plugin->>Plugin: prepare litellm provider
    end
    Plugin->>Cache: read SWR cache (no network yet)
    alt cache hit
        Cache-->>Plugin: cached models
        Plugin->>OC: provider.transform(cached models)
    else cache miss
        Plugin->>LL: GET /v1/models (with auth if set)
        Plugin->>LL: GET /v1/model/info (best-effort)
        LL-->>Plugin: { data: [...models] } + per-model info
        Plugin->>Plugin: enrich models, hide non-chat (embedding/image/audio)
        Plugin->>Plugin: format names, infer modalities + limits + pricing
        Plugin->>OC: provider.transform(discovered models)
        Plugin->>Cache: persist for next startup
    end
    Note over Plugin,Cache: on session.created, revalidate cache in<br/>the background (throttled to 5 min)
    OC->>Plugin: session.created event
    Plugin->>LL: refresh model inventory
    Plugin->>OC: provider.reload() when models changed
```

1. On OpenCode 2 startup the plugin's `setup` registers a provider transform. OpenCode 1 uses the legacy `config` hook.
2. If `providers.litellm` exists, its `settings.baseURL` is used. Otherwise common ports are probed with the same 3 s fail-fast budget per port.
3. With a configured `baseURL` the proxy is not contacted during startup unless the cache is cold; the discovery fetch itself fails fast if the proxy is unreachable.
4. **Fast path:** if a fresh on-disk cache exists (≤ 7 days old), its models are registered synchronously — startup does not wait on network discovery.
5. **Cold path:** `/v1/models` and `/v1/model/info` are fetched in parallel. Models are enriched with info metadata (`mode`, token limits, capability flags, per-token pricing — `/v1/models` omits these for database-defined models) and converted into OpenCode model entries with a resolved `name`, inferred `modalities`, and `cost` (USD/1M tokens, converted from LiteLLM's USD/token). Non-chat models (embedding / image / audio) are excluded from the picker.
6. Discovered models are added alongside user-defined models — never overwriting them — and persisted to the cache.
7. On `session.created`, the cache is revalidated in the background (throttled to once per 5 minutes). V2 calls `provider.reload()` when the inventory changes; V1 surfaces refreshed entries on the next OpenCode start. The cold path is capped at the larger of 20 s and the request timeout (`requestTimeoutMs` or `LITELLM_REQUEST_TIMEOUT_MS`) + 5 s.

> The earlier Desktop limitation applied to OpenCode 1's config-hook path. OpenCode 2 registers models through its provider registry transform.

## 📋 Requirements

- [OpenCode](https://opencode.ai) ≥ 2.0.14 (current 2.x recommended for session hooks, commands and the status tool; tested with 2.6.7); OpenCode 1.18.29+ legacy server entrypoint is deprecated
- A running [LiteLLM](https://github.com/BerriAI/litellm) proxy:
  ```bash
  pip install 'litellm[proxy]'
  litellm --config config.yaml --port 4000
  ```
- Node.js ≥ 20 (or Bun ≥ 1.0)

## 📦 Compatibility matrix

| LiteLLM version | OpenCode version | Status |
|---|---|---|
| ≥ 1.40 | ≥ 2.0.14, or 1.18.29+ (V1 deprecated) | ✅ Supported |
| 1.30 – 1.39 | ≥ 2.0.14, or 1.18.29+ (V1 deprecated) | ⚠️ Should work (older `/v1/models` schema) |
| < 1.30 | any | ❌ Unsupported |

Core discovery and refresh work on OpenCode 2.0.14+; the OpenCode 2 session-hook, command and status-tool features require a host release that provides those plugin APIs (tested with OpenCode 2.6.7). OpenCode 1 support is deprecated and will be removed in the next major release (`2.0`); pin `opencode-plugin-litellm@1` if you need it.

## ❓ FAQ

<details>
<summary><b>Why doesn't a model appear in OpenCode after I add it to LiteLLM?</b></summary>

Once LiteLLM exposes the model (restart or hot-reload LiteLLM if you edited
its `config.yaml`), the plugin picks it up automatically. On OpenCode 2, run
`/litellm-refresh` to force discovery immediately (it logs a per-provider
outcome); otherwise the provider registry refreshes in the background on a new
session when the inventory changed. OpenCode 1 serves the refreshed cache on
the next start. If you still need a hard reset, delete the cache directory
(`~/.cache/opencode-litellm/`, or `$XDG_CACHE_HOME/opencode-litellm/`).
</details>

<details>
<summary><b>Why do discovered models appear in the CLI but not OpenCode Desktop?</b></summary>

This was an OpenCode 1 config-hook limitation. OpenCode 2 registers discovered
models through the provider registry transform. If models are still missing in
OpenCode 2 Desktop, check the plugin log for provider discovery errors.
</details>

<details>
<summary><b>Can I use this with a remote LiteLLM proxy?</b></summary>

Yes. Set `providers.litellm.settings.baseURL` to your remote URL and optionally set `settings.apiKey`. Auto-detection only probes `localhost`, but explicit configuration works against any URL.
</details>

<details>
<summary><b>What happens if LiteLLM is offline at startup?</b></summary>

OpenCode starts normally either way. With a warm on-disk cache, the
previously discovered models are served from the cache — no network call —
so the picker works as usual; only the background refresh is skipped until
the proxy is back. With a cold cache (first run, or after the 7-day expiry),
the plugin logs a warning and you won't see LiteLLM-discovered models until
the proxy is reachable again.
</details>

<details>
<summary><b>Why does the first <code>opencode run</code> fail with <code>Model unavailable: litellm/…</code> on OpenCode 2?</b></summary>

This happens only on OpenCode 2, in a one-shot command (`opencode run`, CI jobs, scripts), when the plugin has no model cache yet. That covers the first run, a cleared or expired cache, and a changed config or credential. OpenCode registers the providers declared under `providers.*` only after plugin setup returns, so the plugin can't discover their models during setup. Discovery starts right after that, but a one-shot command has already resolved its model and fails before the models arrive. With `--standalone`, the process usually exits before discovery reaches the disk cache, so running it again fails the same way. Interactive sessions (TUI, web, desktop) and `opencode serve` aren't affected. This is how the OpenCode host orders startup ([anomalyco/opencode#57421](https://github.com/anomalyco/opencode/issues/57421)), not a plugin bug.

Workarounds:

- **Warm the cache once.** Open an interactive session or run `opencode serve` until the models appear, then stop it. One-shot runs use the cache until it expires (7 days) or the config or credential changes.
- **Pass the connection as plugin options** for CI and scripts. Plugin options are available during setup, so discovery finishes before the command resolves its model, even with a cold cache:

  ```jsonc
  {
    "plugins": [
      {
        "package": "opencode-plugin-litellm@latest",
        "options": {
          "baseURL": "https://litellm.internal.example.com/v1",
          "apiKey": "{env:LITELLM_API_KEY}"
        }
      }
    ]
  }
  ```

  One plugin entry describes one provider. To [split one proxy into several providers](#splitting-one-proxy-into-multiple-providers-includemodels--excludemodels) in a cold one-shot run, warm the cache first.

The OpenCode feature request for a readiness latch ([anomalyco/opencode#56119](https://github.com/anomalyco/opencode/issues/56119)) would remove the need for either workaround.
</details>

<details>
<summary><b>Will my hand-curated model entries be overwritten?</b></summary>

No. The merge is additive: anything you've already defined under `providers.litellm.models` is preserved. Discovered models are only added if their key isn't already present.
</details>

<details>
<summary><b>Why is the npm name <code>opencode-plugin-litellm</code> and not <code>opencode-litellm</code>?</b></summary>

The unscoped `opencode-litellm` was already published by another author when this project was started. The GitHub repo and exported plugin symbol still use the cleaner `opencode-litellm` name.
</details>

<details>
<summary><b>Does this work with Ollama through LiteLLM?</b></summary>

Yes — anything in your LiteLLM `model_list` shows up, including Ollama, Bedrock, Azure, OpenAI, Anthropic, Google, etc. That's the whole point of LiteLLM.
</details>

<details>
<summary><b>My LiteLLM proxy is behind Cloudflare Access — how do I authenticate?</b></summary>

Cloudflare Access intercepts requests before they reach LiteLLM, so a plain `Authorization: Bearer` header isn't enough. Create a [Cloudflare Access Service Token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/) and pass the credentials via `providers.litellm.headers`:

```jsonc
{
  "providers": {
    "litellm": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "https://litellm.your-company.com/v1"
      },
      "headers": {
        "CF-Access-Client-Id": "{env:CF_ACCESS_CLIENT_ID}",
        "CF-Access-Client-Secret": "{env:CF_ACCESS_CLIENT_SECRET}"
      }
    }
  }
}
```

The `customHeaders` map works for any gateway that requires extra HTTP headers — not just Cloudflare.
</details>

<details>
<summary><b>I get <code>Function tools with reasoning_effort are not supported … in /v1/chat/completions</code> — what do I do?</b></summary>

This error comes from OpenAI: their reasoning-tier models (gpt-5, o1, o3, o4) refuse function-tool calls on `/v1/chat/completions` when `reasoning_effort` is set. When LiteLLM reports such a model with `mode: "responses"`, the plugin sends that model to `/v1/responses` and the error goes away. See [Responses API models](#responses-api-models).

- If the model isn't routed, confirm `/v1/model/info` reports `model_info.mode: "responses"` for it. `mode` comes from LiteLLM's model cost map / the model's configured mode — setting `use_responses_api: true` in `litellm_params` does not by itself change it. The plugin acts only on the reported `mode` and does not guess from the model id.
- If you'd rather stay on Chat Completions, leave the model's `reasoningEffort` unset in OpenCode (don't pick a reasoning-effort variant for it).

If your model id doesn't look like a reasoning model to LiteLLM (e.g. you renamed it), also check that its `model_info` in `litellm config.yaml` carries the right `supports_*` flags.
</details>

## 🛠️ Development

```bash
git clone https://github.com/yuseferi/opencode-litellm.git
cd opencode-litellm
npm install
npm run typecheck
npm test
npm run check-docs       # local Markdown links and heading anchors
npm run verify-package   # exports + npm pack tarball contents
npm run smoke            # opt-in live smoke test; requires `opencode` 2.x on PATH
```

`npm run smoke` starts a temporary mock LiteLLM proxy and runs the installed OpenCode CLI in an isolated config directory. It verifies discovery, routing headers/metadata, per-kind model aliasing, body sanitization and the `litellm_status` tool end to end; if `opencode` is missing or not 2.x, it skips cleanly. `check-docs` and `verify-package` run in CI on every PR.

The project is intentionally tiny:

```
src/
├── index.ts                    # Public exports
├── types/index.ts              # LiteLLM API types
├── utils/
│   ├── litellm-api.ts          # health check, discovery (/v1/models + /v1/model/info), endpoints, auto-detect
│   ├── format-model-name.ts    # name formatting, categorization
│   ├── reasoning-efforts.ts    # effort levels from model_info, GPT-5 Pro constraints
│   ├── model-cache.ts          # stale-while-revalidate on-disk model cache
│   ├── model-filter.ts         # includeModels/excludeModels glob filtering
│   ├── model-capabilities.ts   # per-model capability flag overrides
│   ├── model-compatibility.ts  # cacheFormat inference and per-model overrides
│   ├── request-routing.ts      # routing tags/metadata and per-kind model aliasing
│   ├── response-telemetry.ts   # local cost/fallback stats and Retry-After hints
│   ├── litellm-status.ts       # readiness probe, /key/info usage and status reports
│   ├── sso.ts                  # LiteLLM SSO + OIDC sign-in flows
│   ├── transport.ts            # Responses-API routing (mode: "responses")
│   └── opencode-auth.ts        # OpenCode 1 auth-store fallback (legacy auth.json)
├── rpc.ts                      # shared RPC contract for TUI/server status and refresh
├── tui.ts                      # OpenCode TUI status dialog / refresh commands
└── plugin/
    ├── index.ts                # OpenCode 1 server entry and shared discovery logic
    ├── integration.ts          # LiteLLM connect dialog: key + SSO/OIDC methods
    ├── auth.ts                 # OpenCode 1 auth hook (sign-in flows)
    └── v2.ts                   # OpenCode 2 definition, provider transform, hooks, commands and status tool

scripts/smoke-test.mjs          # opt-in live OpenCode + mock LiteLLM smoke test
test/                           # vitest suite for the pure logic and both entrypoints
```

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the full contributor workflow.

## 🗺️ Roadmap

- [x] Proxy health and key spend/budget status via `/litellm-status` and the opt-in `litellm_status` tool
- [x] Session hooks for injecting LiteLLM routing tags, spend-log metadata and per-kind model aliases
- [x] Response cost/fallback telemetry and `Retry-After` aware retries
- [x] `/litellm-refresh` command for an immediate catalog refresh

Have an idea? [Open an issue](https://github.com/yuseferi/opencode-litellm/issues/new).

## 💖 Sponsor

This plugin is free, MIT-licensed, and stays that way. If it saves you time, you can
support its maintenance through **[GitHub Sponsors](https://github.com/sponsors/yuseferi)** —
one-off or recurring, cancel anytime.

[![Sponsor yuseferi on GitHub Sponsors](https://img.shields.io/badge/sponsor-GitHub%20Sponsors-ea4aaa?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/yuseferi)

Not in a position to sponsor? A bug report or a PR helps just as much.

## 🙏 Acknowledgements

Inspired by [`opencode-lmstudio`](https://github.com/agustif/opencode-lmstudio) by [@agustif](https://github.com/agustif) — the architectural blueprint for OpenCode model-discovery plugins.

Built on top of [LiteLLM](https://github.com/BerriAI/litellm) by the [BerriAI](https://github.com/BerriAI) team and [OpenCode](https://opencode.ai) by the OpenCode contributors.

## 📄 License

[MIT](./LICENSE) © [Yusef Mohamadi](https://github.com/yuseferi)
