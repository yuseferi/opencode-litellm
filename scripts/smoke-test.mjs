#!/usr/bin/env node
// Opt-in live smoke test against the installed OpenCode CLI and a mock
// LiteLLM proxy. Exercises model discovery, routing hooks, per-kind model
// aliasing, body sanitization and the opt-in litellm_status tool.
//
// Usage: npm run smoke
// Requires `opencode` on PATH (OpenCode 2.x).

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginPath = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const versionCheck = spawnSync('opencode', ['--version'], { encoding: 'utf8' })
if (versionCheck.error) {
  if (versionCheck.error.code === 'ENOENT') {
    console.error('SKIP: `opencode` CLI was not found on PATH.')
    process.exit(0)
  }
  console.error(`FAIL: could not run opencode --version: ${versionCheck.error.message}`)
  process.exit(1)
}
if (versionCheck.status !== 0) {
  const details = (versionCheck.stderr || versionCheck.stdout || '').trim()
  console.error(
    `FAIL: opencode --version exited with status ${versionCheck.status}${details ? `: ${details}` : ''}`,
  )
  process.exit(1)
}
const opencodeVersion = versionCheck.stdout.trim()
const versionMatch = /(?:^|\s)v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(opencodeVersion)
if (!versionMatch || Number(versionMatch[1]) !== 2) {
  console.error(`SKIP: expected OpenCode 2.x, found ${opencodeVersion || '(empty version output)'}`)
  process.exit(0)
}

const requests = []
let mode = 'chat'
let toolCallIssued = false
const leakCanary = `hidden-value-${Math.random().toString(36).slice(2)}`
const smokeKey = `smoke-key-${Math.random().toString(36).slice(2)}`

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => (raw += chunk))
  req.on('end', () => {
    let body
    try {
      body = raw ? JSON.parse(raw) : undefined
    } catch {
      body = raw
    }
    requests.push({ method: req.method, url: req.url, headers: req.headers, body })
    const json = (status, payload, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(payload))
    }

    if (req.method === 'GET' && req.url === '/v1/models') {
      return json(200, {
        object: 'list',
        data: [{ id: 'mock-model', object: 'model', created: 1, owned_by: 'openai' }],
      })
    }
    if (req.method === 'GET' && req.url === '/v1/model/info') {
      return json(200, {
        data: [
          {
            model_name: 'mock-model',
            model_info: {
              key: 'mock-model',
              mode: 'chat',
              max_input_tokens: 128000,
              max_output_tokens: 4096,
              supports_function_calling: true,
              supported_openai_params: ['max_tokens', 'temperature', 'stream'],
              input_cost_per_token: 0.000001,
              output_cost_per_token: 0.000002,
            },
          },
          {
            model_name: 'cheap-model',
            model_info: {
              key: 'cheap-model',
              mode: 'chat',
              max_input_tokens: 128000,
              max_output_tokens: 4096,
              supports_function_calling: true,
              supported_openai_params: ['max_tokens', 'temperature', 'stream'],
            },
          },
        ],
      })
    }
    if (req.method === 'GET' && req.url === '/health/readiness') {
      return json(200, { status: 'healthy', db: 'connected', version: 'smoke-1.0' })
    }
    if (req.method === 'GET' && req.url === '/key/info') {
      return json(200, {
        key: leakCanary,
        info: { spend: 1.25, max_budget: 10, key_alias: 'smoke' },
      })
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const model = body?.model ?? 'unknown'
      let kind = 'primary'
      try {
        const metadata = req.headers['x-litellm-spend-logs-metadata']
        if (metadata) kind = JSON.parse(metadata).request_kind ?? 'primary'
      } catch {}
      const headers = {
        'x-litellm-response-cost': '0.001',
        'x-litellm-call-id': 'call-smoke',
        'x-litellm-model-id': 'dep-smoke',
        'x-litellm-model-group': model,
      }
      const created = Math.floor(Date.now() / 1000)
      if (!body?.stream) {
        return json(
          200,
          {
            id: 'chatcmpl-smoke',
            object: 'chat.completion',
            created,
            model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'Hello from mock LiteLLM.' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          },
          headers,
        )
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        ...headers,
      })
      const send = (chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      const base = { id: 'chatcmpl-smoke', object: 'chat.completion.chunk', created, model }
      if (kind === 'primary' && mode === 'tool' && !toolCallIssued) {
        toolCallIssued = true
        send({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_status_1',
                    type: 'function',
                    function: { name: 'litellm_status', arguments: '' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })
        send({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '{"provider":"litellm"}' } }],
              },
              finish_reason: null,
            },
          ],
        })
        send({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      const text =
        kind === 'title'
          ? 'Mock title'
          : mode === 'tool'
            ? 'Status tool finished.'
            : 'Hello from mock LiteLLM.'
      send({
        ...base,
        choices: [
          { index: 0, delta: { role: 'assistant', content: text }, finish_reason: null },
        ],
      })
      send({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
      })
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    return json(404, { error: `unknown ${req.method} ${req.url}` })
  })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const baseURL = `http://127.0.0.1:${port}/v1`
const root = mkdtempSync(join(tmpdir(), 'opencode-litellm-smoke-'))
try {
  for (const dir of ['config/opencode', 'data', 'cache', 'state']) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  writeFileSync(
    join(root, 'config', 'opencode', 'opencode.json'),
    JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        plugins: [
          {
            package: pluginPath,
            options: {
              baseURL,
              apiKey: smokeKey,
              routingTags: ['opencode', '{provider_id}', 'agent-{agent}'],
              requestMetadata: {
                session_id: '{session_id}',
                request_kind: '{kind}',
                model: '{model}',
              },
              modelByKind: { title: 'cheap-model' },
              logResponseCost: true,
              statusTool: true,
            },
          },
        ],
        providers: {
          litellm: {
            name: 'LiteLLM (proxy)',
            package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL },
          },
        },
      },
      null,
      2,
    ),
  )

  const env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_STATE_HOME: join(root, 'state'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  }
  delete env.LITELLM_BASE_URL
  delete env.LITELLM_API_KEY
  delete env.LITELLM_MASTER_KEY
  delete env.LITELLM_REQUEST_TIMEOUT_MS
  delete env.LITELLM_MODELS_ENDPOINT
  delete env.LITELLM_MODEL_INFO_ENDPOINT
  delete env.LITELLM_MANAGEMENT_BASE_URL
  delete env.LITELLM_HEALTHY_ONLY
  delete env.LITELLM_STATUS_TOOL
  delete env.OPENCODE_SERVER
  delete env.OPENCODE_CONFIG
  delete env.OPENCODE_CONFIG_DIR
  delete env.OPENCODE_CONFIG_CONTENT

  function runOpenCode(prompt, extraArgs = []) {
    const before = requests.length
    return new Promise((resolve, reject) => {
      const child = spawn(
        'opencode',
        [
          'run',
          '--standalone',
          '--model',
          'litellm/mock-model',
          '--format',
          'json',
          '--print-logs',
          '--log-level',
          'warn',
          ...extraArgs,
          prompt,
        ],
        { cwd: root, env },
      )
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => (stdout += chunk))
      child.stderr.on('data', (chunk) => (stderr += chunk))
      const timer = setTimeout(() => child.kill('SIGTERM'), 90000)
      child.on('error', reject)
      child.on('close', (code) => {
        clearTimeout(timer)
        resolve({ code, stdout, stderr, requests: requests.slice(before) })
      })
    })
  }

  function chatRequests(list) {
    return list.filter(
      (r) => r.method === 'POST' && /^\/v1\/(chat\/completions|responses)$/.test(r.url),
    )
  }

  function metadataOf(request) {
    const header = request.headers['x-litellm-spend-logs-metadata']
    return header ? JSON.parse(header) : undefined
  }

  const checks = []
  function check(name, fn) {
    fn()
    checks.push(name)
    console.log(`  ✓ ${name}`)
  }

  console.log(`OpenCode: ${opencodeVersion}`)
    console.log('Scenario 1: discovery, routing headers and per-kind model alias')
    mode = 'chat'
    const chatRun = await runOpenCode('Say hello')
    check('opencode run exits 0', () => assert.equal(chatRun.code, 0))
    const chatCalls = chatRequests(chatRun.requests)
    const title = chatCalls.find((r) => metadataOf(r)?.request_kind === 'title')
    const primary = chatCalls.find((r) => metadataOf(r)?.request_kind === 'primary')
    check('title request uses cheap-model alias', () => {
      assert.ok(title)
      assert.equal(title.body.model, 'cheap-model')
    })
    check('routing tags and metadata headers are present', () => {
      assert.equal(title.headers['x-litellm-tags'], 'opencode,litellm,agent-title')
      assert.equal(primary.headers['x-litellm-tags'], 'opencode,litellm,agent-build')
      assert.deepEqual(metadataOf(primary), {
        session_id: metadataOf(primary).session_id,
        request_kind: 'primary',
        model: 'mock-model',
      })
      assert.match(metadataOf(primary).session_id, /^ses_/)
    })
    check('authorization header is sent', () => {
      assert.equal(primary.headers.authorization, `Bearer ${smokeKey}`)
    })
    check('plugin-only settings are stripped from request bodies', () => {
      for (const request of chatCalls) {
        const keys = [
          'routingTags',
          'requestMetadata',
          'modelByKind',
          'logResponseCost',
          'statusTool',
          'includeModelHealth',
          'includeSpend',
          'budgetWarningPercent',
        ]
        assert.deepEqual(
          keys.filter((key) => request.body && Object.hasOwn(request.body, key)),
          [],
        )
      }
    })

    console.log('Scenario 2: litellm_status tool execution')
    mode = 'tool'
    toolCallIssued = false
    const toolRun = await runOpenCode('Call the litellm_status tool and report what it says.', [
      '--auto',
    ])
    check('tool run exits 0', () => assert.equal(toolRun.code, 0))
    const primaryCalls = chatRequests(toolRun.requests).filter(
      (r) => metadataOf(r)?.request_kind === 'primary',
    )
    check('litellm_status is offered to the model', () => {
      assert.ok(primaryCalls.length >= 1)
      const names = (primaryCalls[0].body.tools ?? []).map(
        (tool) => tool.function?.name ?? tool.name,
      )
      assert.ok(names.includes('litellm_status'))
    })
    check('status probes hit readiness and key info', () => {
      assert.ok(toolRun.requests.some((r) => r.method === 'GET' && r.url === '/health/readiness'))
      assert.ok(toolRun.requests.some((r) => r.method === 'GET' && r.url === '/key/info'))
    })
    check('tool result contains the status report without leaking secrets', () => {
      const toolMessage = (primaryCalls[1]?.body.messages ?? []).find(
        (message) => message.role === 'tool',
      )
      assert.ok(toolMessage)
      const content = JSON.stringify(toolMessage)
      assert.match(content, /LiteLLM status:/)
      assert.match(content, /healthy \(HTTP 200/)
      assert.match(
        content,
        /spend \$1\.25 \/ budget \$10 \(12\.5% used, \$8\.75 remaining\)/,
      )
      assert.match(content, /models: mock-model: 2 responses/)
      assert.ok(!content.includes(leakCanary))
    })
    check('final assistant response completes', () => {
      assert.ok(toolRun.stdout.includes('Status tool finished.'))
    })

    console.log(`\nSmoke test passed (${checks.length} checks).`)
} finally {
  server.close()
  rmSync(root, { recursive: true, force: true })
}
