// Zero-dependency OpenAI-compatible client for local model servers:
// Ollama, llama.cpp `llama-server`, LM Studio and MLX servers over `http://127.0.0.1:<port>/v1/...`.
//
// Two hard invariants (ADR-075, ADR-090):
//   1. When `local` is unset in the manifest, no socket is ever opened.
//   2. Non-loopback URLs are refused before any socket is opened unless `allowRemote`
//      (`--allow-remote`) is explicitly set.

import {
  DEFAULT_LOCAL_TIMEOUT_MS,
  isLoopbackUrl,
  parseLocalConfig,
  readLocalConfig,
  resolveEndpointUrl,
} from './config.mjs';
import { probeBuiltinEmbed } from '../index/embed-builtin.mjs';
import { hasVectorSignal } from '../index/vector-values.mjs';
import { dataBasis, redactSecrets, requestJson } from './transport.mjs';

function guardEndpoint(endpoint, { allowRemote = false } = {}) {
  if (!endpoint || typeof endpoint !== 'object') {
    return { ok: false, error: 'local model endpoint is not configured', refusedRemote: false };
  }
  // `url` and `model` are validated once, where the config is read
  // (`local/config.mjs`): an endpoint that reaches this function has both. What is left
  // here is the one rule the config cannot enforce - a loopback-only default - and that
  // is why this function still exists.
  const rawUrl = typeof endpoint.url === 'string' ? endpoint.url.trim() : '';
  const model = typeof endpoint.model === 'string' ? endpoint.model.trim() : '';
  const apiKey = typeof endpoint.apiKey === 'string' && endpoint.apiKey.length > 0 ? endpoint.apiKey : null;
  const loopback = isLoopbackUrl(rawUrl);
  if (!loopback && !allowRemote) {
    return {
      ok: false,
      refusedRemote: true,
      error: `refused non-loopback URL ${rawUrl} without --allow-remote (ADR-075)`,
    };
  }
  return {
    ok: true,
    url: rawUrl,
    baseUrl: resolveEndpointUrl(rawUrl, ''),
    model,
    apiKey,
    timeoutMs: Number.isInteger(endpoint.timeoutMs) && endpoint.timeoutMs > 0
      ? endpoint.timeoutMs
      : DEFAULT_LOCAL_TIMEOUT_MS,
    loopback,
  };
}

/**
 * Query `GET <baseUrl>/v1/models` on an OpenAI-compatible local server.
 */
export async function localModels(endpoint, { allowRemote = false, fetchImpl = globalThis.fetch, limits = undefined } = {}) {
  const guard = guardEndpoint(endpoint, { allowRemote });
  if (!guard.ok) {
    return {
      ok: false,
      models: [],
      error: guard.error,
      refusedRemote: guard.refusedRemote,
      socketOpened: false,
    };
  }

  const targetUrl = resolveEndpointUrl(guard.baseUrl, '/models');
  const res = await requestJson(targetUrl, {
    method: 'GET',
    timeoutMs: guard.timeoutMs,
    apiKey: guard.apiKey,
    fetchImpl,
    limits,
  });
  if (!res.ok) {
    return {
      ok: false,
      models: [],
      status: res.status,
      error: res.error,
      refusedRemote: false,
      socketOpened: res.socketOpened,
    };
  }

  const rawList = Array.isArray(res.data.data)
    ? res.data.data
    : Array.isArray(res.data.models)
      ? res.data.models
      : [];
  const models = rawList
    .map((item) => (typeof item === 'string' ? item : item?.id ?? item?.name ?? ''))
    .map((id) => String(id).trim())
    .filter(Boolean);

  return {
    ok: true,
    models,
    status: res.status,
    error: null,
    refusedRemote: false,
    socketOpened: true,
    basis: dataBasis({
      model: guard.model,
      url: targetUrl,
      requestBytes: res.requestBytes,
      responseBytes: res.responseBytes,
      redirects: res.redirects,
    }),
  };
}

/**
 * Send a `POST <baseUrl>/v1/chat/completions` request to an OpenAI-compatible local server.
 */
export async function localChat(
  endpoint,
  {
    messages = undefined,
    prompt = '',
    system = undefined,
    temperature = 0,
    maxTokens = 256,
    allowRemote = false,
    fetchImpl = globalThis.fetch,
    limits = undefined,
  } = {},
) {
  const guard = guardEndpoint(endpoint, { allowRemote });
  if (!guard.ok) {
    return {
      ok: false,
      content: null,
      model: endpoint?.model ?? null,
      usage: null,
      error: guard.error,
      refusedRemote: guard.refusedRemote,
      socketOpened: false,
    };
  }

  const chatMessages = Array.isArray(messages) && messages.length > 0
    ? messages
    : [
        ...(system ? [{ role: 'system', content: String(system) }] : []),
        { role: 'user', content: String(prompt) },
      ];

  const targetUrl = resolveEndpointUrl(guard.baseUrl, '/chat/completions');
  const res = await requestJson(targetUrl, {
    method: 'POST',
    body: {
      model: guard.model,
      messages: chatMessages,
      temperature,
      ...(Number.isInteger(maxTokens) && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
      stream: false,
    },
    timeoutMs: guard.timeoutMs,
    apiKey: guard.apiKey,
    fetchImpl,
    limits,
  });

  if (!res.ok) {
    return {
      ok: false,
      content: null,
      model: guard.model,
      usage: null,
      error: res.error,
      refusedRemote: false,
      socketOpened: res.socketOpened,
    };
  }

  const choice = Array.isArray(res.data.choices) ? res.data.choices[0] : null;
  const message = choice?.message ?? {};
  // Prefer the final answer. A reasoning model (omlx, Qwen3-thinking) emits its
  // output in `reasoning_content` and leaves `content` empty or absent when the
  // budget is tiny (e.g. doctor's 1-token ping), so fall back to it, then the
  // legacy `text` field. Whitespace-only output counts as absent.
  const content = [message.content, message.reasoning_content, choice?.text]
    .map((value) => (typeof value === 'string' && value.trim().length > 0 ? value : null))
    .find((value) => value !== null) ?? null;

  if (content === null) {
    return {
      ok: false,
      content: null,
      model: guard.model,
      usage: null,
      error: `POST ${targetUrl} returned no choice content`,
      refusedRemote: false,
      socketOpened: true,
    };
  }

  return {
    ok: true,
    content,
    model: typeof res.data.model === 'string' ? res.data.model : guard.model,
    usage: res.data.usage ?? null,
    error: null,
    refusedRemote: false,
    socketOpened: true,
    basis: dataBasis({
      model: guard.model,
      url: targetUrl,
      requestBytes: res.requestBytes,
      responseBytes: res.responseBytes,
      redirects: res.redirects,
    }),
  };
}

// A server can answer a name it does not serve with another model's vectors. It can also
// answer under an alias of the same model, so this warns and never refuses.
function substitutedModel(guard, answered) {
  const name = typeof answered === 'string' ? answered.trim() : '';
  if (!name || name === guard.model) return null;
  return `the embedding endpoint answered with model "${redactSecrets(name, guard.apiKey)}", `
    + `but \`local.embed.model\` names "${guard.model}"; check which model the server serves`;
}

/**
 * Send a `POST <baseUrl>/v1/embeddings` request to an OpenAI-compatible local server.
 */
export async function localEmbed(
  endpoint,
  { input, allowRemote = false, fetchImpl = globalThis.fetch, limits = undefined } = {},
) {
  const guard = guardEndpoint(endpoint, { allowRemote });
  if (!guard.ok) {
    return {
      ok: false,
      embeddings: [],
      dimensions: 0,
      model: endpoint?.model ?? null,
      usage: null,
      error: guard.error,
      refusedRemote: guard.refusedRemote,
      socketOpened: false,
    };
  }

  const targetUrl = resolveEndpointUrl(guard.baseUrl, '/embeddings');
  const res = await requestJson(targetUrl, {
    method: 'POST',
    body: {
      model: guard.model,
      input: Array.isArray(input) ? input.map(String) : String(input ?? ''),
    },
    timeoutMs: guard.timeoutMs,
    apiKey: guard.apiKey,
    fetchImpl,
    limits,
  });

  if (!res.ok) {
    return {
      ok: false,
      embeddings: [],
      dimensions: 0,
      model: guard.model,
      usage: null,
      error: res.error,
      refusedRemote: false,
      socketOpened: res.socketOpened,
    };
  }

  const entries = res.data.data;
  const indexed = Array.isArray(entries) && entries.some((entry) => entry?.index !== undefined);
  const ordered = indexed ? [...entries].sort((a, b) => a?.index - b?.index) : entries;
  const rawVectors = Array.isArray(ordered)
    ? ordered.map((entry) => entry?.embedding)
    : Array.isArray(res.data.embeddings)
      ? res.data.embeddings
      : Array.isArray(res.data.embedding)
        ? [res.data.embedding]
        : [];

  const count = Array.isArray(input) ? input.length : 1;
  const dimensions = rawVectors[0]?.length ?? 0;
  if (!count || rawVectors.length !== count
      || (indexed && !ordered.every((entry, index) => entry?.index === index))
      || !rawVectors.every((vec) => hasVectorSignal(vec, dimensions))) {
    return {
      ok: false,
      embeddings: [],
      dimensions: 0,
      model: guard.model,
      usage: null,
      error: `POST ${targetUrl} returned no valid embedding vector`,
      refusedRemote: false,
      socketOpened: true,
    };
  }

  return {
    ok: true,
    embeddings: rawVectors,
    dimensions,
    model: typeof res.data.model === 'string' ? res.data.model : guard.model,
    warning: substitutedModel(guard, res.data.model),
    usage: res.data.usage ?? null,
    error: null,
    refusedRemote: false,
    socketOpened: true,
    basis: dataBasis({
      model: guard.model,
      url: targetUrl,
      requestBytes: res.requestBytes,
      responseBytes: res.responseBytes,
      redirects: res.redirects,
    }),
  };
}

function summarizeBlockedEndpoint(endpoint) {
  if (!endpoint) return null;
  return {
    role: endpoint.role,
    configured: true,
    ok: false,
    status: endpoint.blocked ? 'refused-remote' : 'skipped',
    url: endpoint.baseUrl,
    model: endpoint.model,
    loopback: endpoint.loopback,
    error: endpoint.blocked
      ? `refused non-loopback URL ${endpoint.url} without --allow-remote (ADR-075)`
      : 'skipped due to configuration errors',
  };
}

/**
 * Probe the capabilities of the repository's configured local model endpoints (`simt local doctor`).
 *
 * When `local` is unset in the manifest, returns `status: 'unconfigured'` with
 * `socketsOpened: 0` without calling `fetchImpl`. When any endpoint is non-loopback
 * and `allowRemote` is false, refuses with `status: 'refused-remote'` and `socketsOpened: 0`.
 */
export async function probeLocal(
  root,
  { manifest = undefined, allowRemote = false, fetchImpl = globalThis.fetch } = {},
) {
  const config =
    manifest !== undefined
      ? { ...parseLocalConfig(manifest, { allowRemote }), manifestExists: true, manifestError: null }
      : await readLocalConfig(root, { allowRemote });

  if (config.manifestError !== null) {
    return {
      ok: false,
      configured: false,
      status: 'invalid-manifest',
      allowRemote,
      remoteBlocked: false,
      socketsOpened: 0,
      chat: null,
      embed: null,
      findings: config.findings,
    };
  }

  if (!config.configured) {
    return {
      ok: true,
      configured: false,
      status: 'unconfigured',
      allowRemote,
      remoteBlocked: false,
      socketsOpened: 0,
      chat: null,
      embed: null,
      findings: [],
    };
  }

  if (config.findings.length > 0) {
    return {
      ok: false,
      configured: true,
      status: config.remoteBlocked ? 'refused-remote' : 'invalid-config',
      allowRemote,
      remoteBlocked: config.remoteBlocked,
      socketsOpened: 0,
      chat: summarizeBlockedEndpoint(config.chat),
      embed: summarizeBlockedEndpoint(config.embed),
      findings: config.findings,
    };
  }

  let socketsOpened = 0;
  const findings = [];
  let chatReport = null;
  let embedReport = null;

  if (config.chat) {
    const modelsRes = await localModels(config.chat, { allowRemote, fetchImpl });
    if (modelsRes.socketOpened) socketsOpened += 1;
    const chatRes = await localChat(config.chat, {
      messages: [{ role: 'user', content: 'ping' }],
      maxTokens: 1,
      temperature: 0,
      allowRemote,
      fetchImpl,
    });
    if (chatRes.socketOpened) socketsOpened += 1;

    if (!chatRes.ok) findings.push(`chat probe failed: ${chatRes.error}`);

    chatReport = {
      role: 'chat',
      configured: true,
      ok: chatRes.ok,
      status: chatRes.ok ? 'ok' : 'unreachable',
      url: config.chat.baseUrl,
      model: config.chat.model,
      responseModel: chatRes.ok ? chatRes.model : null,
      loopback: config.chat.loopback,
      modelListed: modelsRes.ok ? modelsRes.models.includes(config.chat.model) : null,
      models: modelsRes.ok ? modelsRes.models : [],
      error: chatRes.ok ? null : chatRes.error,
    };
  }

  if (config.embed) {
    if (config.embed.mode === 'builtin') {
      // Builtin has no URL and no server: probing it is one in-process inference, and
      // a failure is the adapter's absence, not an unreachable endpoint.
      const builtin = await probeBuiltinEmbed(config.embed.model, { root });
      if (!builtin.ok) findings.push(`embed probe failed: ${builtin.error}`);
      embedReport = {
        role: 'embed',
        mode: 'builtin',
        configured: true,
        ok: builtin.ok,
        status: builtin.ok ? 'ok' : 'unavailable',
        url: '',
        model: config.embed.model,
        responseModel: builtin.ok ? config.embed.model : null,
        loopback: true,
        modelListed: null,
        models: [],
        dimensions: builtin.dimensions,
        error: builtin.ok ? null : builtin.error,
        cause: builtin.cause ?? null,
        source: builtin.source ?? null,
        store: builtin.store ?? null,
        sha256: builtin.sha256 ?? null,
      };
    } else {
      const modelsRes = await localModels(config.embed, { allowRemote, fetchImpl });
      if (modelsRes.socketOpened) socketsOpened += 1;
      const embedRes = await localEmbed(config.embed, {
        input: 'ping',
        allowRemote,
        fetchImpl,
      });
      if (embedRes.socketOpened) socketsOpened += 1;

      if (!embedRes.ok) findings.push(`embed probe failed: ${embedRes.error}`);

      embedReport = {
        role: 'embed',
        configured: true,
        ok: embedRes.ok,
        status: embedRes.ok ? 'ok' : 'unreachable',
        url: config.embed.baseUrl,
        model: config.embed.model,
        responseModel: embedRes.ok ? embedRes.model : null,
        warning: embedRes.warning ?? null,
        loopback: config.embed.loopback,
        modelListed: modelsRes.ok ? modelsRes.models.includes(config.embed.model) : null,
        models: modelsRes.ok ? modelsRes.models : [],
        dimensions: embedRes.ok ? embedRes.dimensions : null,
        error: embedRes.ok ? null : embedRes.error,
      };
    }
  }

  const ok =
    (chatReport === null || chatReport.ok) &&
    (embedReport === null || embedReport.ok);
  // A builtin model that cannot load is not an unreachable server, and the remedy for
  // each sends the reader somewhere different.
  const unavailable = !ok && [chatReport, embedReport].some((report) => report?.status === 'unavailable');

  return {
    ok,
    configured: true,
    status: ok ? 'ok' : unavailable ? 'unavailable' : 'unreachable',
    allowRemote,
    remoteBlocked: false,
    socketsOpened,
    chat: chatReport,
    embed: embedReport,
    findings,
  };
}
