#!/usr/bin/env node
/**
 * Claude Desktop → AWS Bedrock Proxy
 *
 * How it works:
 *  - Claude Desktop is configured via MDM plist to use http://localhost:3001 as its base URL
 *  - POST /v1/messages → translated to Bedrock Converse/ConverseStream, response translated back
 *  - Everything else → transparently proxied to https://claude.ai (web UI passthrough)
 *
 * Usage:
 *   AWS_REGION=us-east-1 node proxy.js
 */

const http = require('http');
const https = require('https');
const { BedrockRuntimeClient, ConverseCommand, ConverseStreamCommand } = require('@aws-sdk/client-bedrock-runtime');

const PORT = 3001;
const CLAUDE_AI_HOST = 'claude.ai';
const AWS_REGION = process.env.AWS_REGION || 'us-east-1';

// ── Decrypt Electron session cookies from macOS ──────────────────────────────

const { execSync } = require('child_process');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const os = require('os');

let SESSION_COOKIES = '';

function loadSessionCookies() {
  try {
    const keychainPass = execSync("security find-generic-password -s 'Claude Safe Storage' -a 'Claude Key' -w 2>/dev/null").toString().trim();
    const passBytes = Buffer.from(keychainPass, 'utf8');
    const key = crypto.pbkdf2Sync(passBytes, 'saltysalt', 1003, 16, 'sha1');

    const dbPath = `${os.homedir()}/Library/Application Support/Claude/Cookies`;
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rows = db.prepare(
      "SELECT host_key, name, encrypted_value FROM cookies WHERE host_key LIKE '%claude%'"
    ).all();

    const cookieMap = {};
    for (const row of rows) {
      const enc = row.encrypted_value;
      if (enc && enc.slice(0, 3).toString() === 'v10') {
        try {
          const ciphertext = enc.slice(3);
          const iv = Buffer.alloc(16, ' ');
          const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
          const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
          // Extract the readable ASCII portion (strip leading non-printable bytes)
          const str = decrypted.toString('utf8').replace(/^\x00+/, '').replace(/[^\x20-\x7E]+/g, '');
          if (str && str.length > 3) cookieMap[row.name] = str;
        } catch { /* skip */ }
      }
    }
    db.close();

    SESSION_COOKIES = Object.entries(cookieMap)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    console.log(`Loaded ${Object.keys(cookieMap).length} session cookies`);
  } catch (err) {
    console.warn('Could not load session cookies:', err.message);
  }
}

loadSessionCookies();

// Map Anthropic model IDs → Bedrock model IDs
const MODEL_MAP = {
  'claude-opus-4-20250514':       'us.anthropic.claude-opus-4-20250514-v1:0',
  'claude-opus-4-1-20250805':     'us.anthropic.claude-opus-4-5-20251101-v1:0',
  'claude-sonnet-4-5-20250929':   'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  'claude-haiku-4-5-20251001':    'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  'claude-3-7-sonnet-20250219':   'us.anthropic.claude-3-7-sonnet-20250219-v1:0',
  'claude-3-5-sonnet-20241022':   'us.anthropic.claude-3-5-sonnet-20241022-v2:0',
  'claude-3-5-haiku-20241022':    'us.anthropic.claude-3-5-haiku-20241022-v1:0',
};
// Default fallback model if we don't recognize the model
const DEFAULT_MODEL = process.env.BEDROCK_MODEL || 'us.anthropic.claude-sonnet-4-5-20250929-v1:0';

const bedrock = new BedrockRuntimeClient({ region: AWS_REGION });

// ── Anthropic → Bedrock translation ────────────────────────────────────────

function toBedrockMessages(messages) {
  return messages.map(msg => ({
    role: msg.role,
    content: Array.isArray(msg.content)
      ? msg.content.map(block => {
          if (block.type === 'text') return { text: block.text };
          if (block.type === 'image') {
            return {
              image: {
                format: block.source.media_type.split('/')[1],
                source: block.source.type === 'base64'
                  ? { bytes: Buffer.from(block.source.data, 'base64') }
                  : { bytes: block.source.data },
              },
            };
          }
          if (block.type === 'tool_use') {
            return {
              toolUse: {
                toolUseId: block.id,
                name: block.name,
                input: block.input,
              },
            };
          }
          if (block.type === 'tool_result') {
            return {
              toolResult: {
                toolUseId: block.tool_use_id,
                content: Array.isArray(block.content)
                  ? block.content.map(c => ({ text: c.text }))
                  : [{ text: String(block.content) }],
                status: block.is_error ? 'error' : 'success',
              },
            };
          }
          return { text: JSON.stringify(block) };
        })
      : [{ text: String(msg.content) }],
  }));
}

function toBedrockTools(tools) {
  if (!tools || tools.length === 0) return undefined;
  return {
    tools: tools.map(t => ({
      toolSpec: {
        name: t.name,
        description: t.description,
        inputSchema: { json: t.input_schema },
      },
    })),
  };
}

function bedrockModelId(anthropicModel) {
  return MODEL_MAP[anthropicModel] || DEFAULT_MODEL;
}

// ── Bedrock → Anthropic translation (non-streaming) ────────────────────────

function fromBedrockResponse(bedrockResp, anthropicModel, requestId) {
  const output = bedrockResp.output?.message;
  const usage = bedrockResp.usage;

  const content = (output?.content || []).map(block => {
    if (block.text !== undefined) return { type: 'text', text: block.text };
    if (block.toolUse) {
      return {
        type: 'tool_use',
        id: block.toolUse.toolUseId,
        name: block.toolUse.name,
        input: block.toolUse.input,
      };
    }
    return { type: 'text', text: JSON.stringify(block) };
  });

  return {
    id: requestId || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content,
    model: anthropicModel,
    stop_reason: bedrockResp.stopReason === 'end_turn' ? 'end_turn'
      : bedrockResp.stopReason === 'tool_use' ? 'tool_use'
      : bedrockResp.stopReason === 'max_tokens' ? 'max_tokens'
      : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: usage?.inputTokens || 0,
      output_tokens: usage?.outputTokens || 0,
    },
  };
}

// ── Streaming: Bedrock events → Anthropic SSE ──────────────────────────────

async function handleStreamingRequest(anthropicBody, res) {
  const modelId = bedrockModelId(anthropicBody.model);
  const msgId = `msg_${Date.now()}`;

  const converseInput = {
    modelId,
    messages: toBedrockMessages(anthropicBody.messages),
    ...(anthropicBody.system && {
      system: Array.isArray(anthropicBody.system)
        ? anthropicBody.system.map(s => ({ text: s.text }))
        : [{ text: anthropicBody.system }],
    }),
    inferenceConfig: {
      maxTokens: anthropicBody.max_tokens || 4096,
      ...(anthropicBody.temperature !== undefined && { temperature: anthropicBody.temperature }),
      ...(anthropicBody.top_p !== undefined && { topP: anthropicBody.top_p }),
      ...(anthropicBody.stop_sequences?.length && { stopSequences: anthropicBody.stop_sequences }),
    },
    ...(anthropicBody.tools?.length && { toolConfig: toBedrockTools(anthropicBody.tools) }),
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });

  function sse(event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  try {
    const cmd = new ConverseStreamCommand(converseInput);
    const resp = await bedrock.send(cmd);

    let inputTokens = 0, outputTokens = 0;
    let blockIndex = 0;
    let currentBlockType = null;

    // message_start
    sse('message_start', {
      type: 'message_start',
      message: {
        id: msgId, type: 'message', role: 'assistant', content: [],
        model: anthropicBody.model, stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });

    for await (const event of resp.stream) {
      if (event.messageStart) {
        // Already sent message_start
      } else if (event.contentBlockStart) {
        const block = event.contentBlockStart.contentBlock;
        if (block?.toolUse) {
          currentBlockType = 'tool_use';
          sse('content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: {
              type: 'tool_use',
              id: block.toolUse.toolUseId,
              name: block.toolUse.name,
              input: {},
            },
          });
        } else {
          currentBlockType = 'text';
          sse('content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'text', text: '' },
          });
        }
      } else if (event.contentBlockDelta) {
        const delta = event.contentBlockDelta.delta;
        if (delta?.text !== undefined) {
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'text_delta', text: delta.text },
          });
        } else if (delta?.toolUse?.input !== undefined) {
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'input_json_delta', partial_json: delta.toolUse.input },
          });
        }
      } else if (event.contentBlockStop) {
        sse('content_block_stop', { type: 'content_block_stop', index: blockIndex });
        blockIndex++;
        currentBlockType = null;
      } else if (event.messageStop) {
        const stopReason = event.messageStop.stopReason === 'end_turn' ? 'end_turn'
          : event.messageStop.stopReason === 'tool_use' ? 'tool_use'
          : event.messageStop.stopReason === 'max_tokens' ? 'max_tokens'
          : 'end_turn';

        sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: { output_tokens: outputTokens },
        });
        sse('message_stop', { type: 'message_stop' });
      } else if (event.metadata?.usage) {
        inputTokens = event.metadata.usage.inputTokens || 0;
        outputTokens = event.metadata.usage.outputTokens || 0;
      }
    }

    res.end();
  } catch (err) {
    console.error('[bedrock stream error]', err.message);
    sse('error', { type: 'error', error: { type: 'api_error', message: err.message } });
    res.end();
  }
}

// ── Non-streaming Bedrock call ──────────────────────────────────────────────

async function handleNonStreamingRequest(anthropicBody, res) {
  const modelId = bedrockModelId(anthropicBody.model);
  const msgId = `msg_${Date.now()}`;

  const converseInput = {
    modelId,
    messages: toBedrockMessages(anthropicBody.messages),
    ...(anthropicBody.system && {
      system: Array.isArray(anthropicBody.system)
        ? anthropicBody.system.map(s => ({ text: s.text }))
        : [{ text: anthropicBody.system }],
    }),
    inferenceConfig: {
      maxTokens: anthropicBody.max_tokens || 4096,
      ...(anthropicBody.temperature !== undefined && { temperature: anthropicBody.temperature }),
      ...(anthropicBody.top_p !== undefined && { topP: anthropicBody.top_p }),
      ...(anthropicBody.stop_sequences?.length && { stopSequences: anthropicBody.stop_sequences }),
    },
    ...(anthropicBody.tools?.length && { toolConfig: toBedrockTools(anthropicBody.tools) }),
  };

  try {
    const cmd = new ConverseCommand(converseInput);
    const bedrockResp = await bedrock.send(cmd);
    const anthropicResp = fromBedrockResponse(bedrockResp, anthropicBody.model, msgId);

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify(anthropicResp));
  } catch (err) {
    console.error('[bedrock error]', err.message);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { type: 'api_error', message: err.message } }));
  }
}

// ── Transparent claude.ai proxy ─────────────────────────────────────────────

function proxyToClaudeAI(req, body, res) {
  // Merge incoming cookies with our decrypted session cookies
  const incomingCookies = req.headers['cookie'] || '';
  const mergedCookies = [incomingCookies, SESSION_COOKIES].filter(Boolean).join('; ');

  const options = {
    hostname: CLAUDE_AI_HOST,
    port: 443,
    path: req.url,
    method: req.method,
    headers: {
      ...req.headers,
      host: CLAUDE_AI_HOST,
      ...(mergedCookies && { cookie: mergedCookies }),
    },
  };

  const proxyReq = https.request(options, proxyRes => {
    // Rewrite Set-Cookie domain from .claude.ai to localhost
    const headers = { ...proxyRes.headers };
    if (headers['set-cookie']) {
      headers['set-cookie'] = headers['set-cookie'].map(cookie =>
        cookie
          .replace(/Domain=\.claude\.ai/gi, 'Domain=localhost')
          .replace(/Domain=claude\.ai/gi, 'Domain=localhost')
          .replace(/; Secure/gi, '') // Remove Secure flag for HTTP
      );
    }
    // Allow cross-origin for our proxy
    headers['access-control-allow-origin'] = '*';
    headers['access-control-allow-credentials'] = 'true';

    res.writeHead(proxyRes.statusCode, headers);
    proxyRes.pipe(res);
  });

  proxyReq.on('error', err => {
    console.error('[proxy error]', req.url, err.message);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'proxy_error', message: err.message }));
  });

  if (body) proxyReq.write(body);
  proxyReq.end();
}

// ── Main server ─────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return;
  }

  // Read body
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', async () => {
    // ── Intercept: POST /v1/messages → Bedrock ──
    if (req.method === 'POST' && req.url === '/v1/messages') {
      let parsed;
      try { parsed = JSON.parse(body); } catch {
        res.writeHead(400); res.end('bad json'); return;
      }
      console.log(`[bedrock] ${parsed.model} stream=${!!parsed.stream} msgs=${parsed.messages?.length}`);
      if (parsed.stream) {
        await handleStreamingRequest(parsed, res);
      } else {
        await handleNonStreamingRequest(parsed, res);
      }
      return;
    }

    // ── Everything else → claude.ai ──
    const isApiCall = req.url.startsWith('/api/') || req.url.startsWith('/v1/');
    if (!isApiCall) {
      // Log web UI requests briefly
      console.log(`[ui] ${req.method} ${req.url.substring(0, 80)}`);
    } else {
      console.log(`[api] ${req.method} ${req.url.substring(0, 80)}`);
    }

    proxyToClaudeAI(req, body || null, res);
  });
});

server.listen(PORT, () => {
  console.log(`Claude→Bedrock proxy running on http://localhost:${PORT}`);
  console.log(`AWS Region: ${AWS_REGION}`);
  console.log(`Default model: ${DEFAULT_MODEL}`);
  console.log('Intercepting POST /v1/messages → Bedrock');
  console.log('Proxying everything else → https://claude.ai');
});
