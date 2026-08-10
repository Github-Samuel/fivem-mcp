import { config } from './config.js';

/** A failure to reach or talk to sd-mcp, as opposed to a verb that ran and said no. */
export class BridgeError extends Error {}

/**
 * Turn the many ways a fetch can fail into one actionable sentence.
 *
 * "ECONNREFUSED" on its own sends you looking in the wrong place; naming the
 * two things that are actually ever wrong - server down, or resource not
 * started - turns a dead end into a next step.
 */
function describeTransportFailure(error) {
  if (error.name === 'AbortError') {
    return `sd-mcp did not respond within ${config.requestTimeoutMs}ms. The server may be hitching or the client may be frozen.`;
  }

  const cause = error.cause?.code ?? error.code ?? error.message;

  if (cause === 'ECONNREFUSED') {
    return `Nothing is listening at ${config.rpcUrl}. The FXServer is probably not running.`;
  }

  return `Cannot reach sd-mcp at ${config.rpcUrl} (${cause}). Check the server is up and 'sd-mcp' is started.`;
}

/**
 * FXServer answers unmatched paths with a plain-text "Route ... not found".
 * That is not a transport problem - it is the specific, fixable case of the
 * server being up while the resource is not, so it gets its own instruction.
 */
function describeNonJson(body, status) {
  if (/^Route .* not found/i.test(body.trim())) {
    return `The FXServer is up, but the 'sd-mcp' resource is not started. Run this once in the server console:\n  refresh\n  ensure sd-mcp`;
  }

  return `sd-mcp returned non-JSON (HTTP ${status}): ${body.slice(0, 300)}`;
}

/**
 * Call a method on the sd-mcp bridge.
 *
 * @param {string} method
 * @param {Record<string, unknown>} [params]
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, result?: unknown, error?: string, output?: string[] }>}
 */
export async function rpc(method, params = {}, options = {}) {
  const timeoutMs = options.timeoutMs ?? config.requestTimeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;

  try {
    response = await fetch(`${config.rpcUrl}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // The server's own timeout must fire before ours, so it gets a slightly
      // shorter budget and we surface its specific error instead of an abort.
      body: JSON.stringify({ token: config.token, method, params: { ...params, timeout: timeoutMs - 2000 } }),
      signal: controller.signal,
    });
  } catch (error) {
    throw new BridgeError(describeTransportFailure(error));
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new BridgeError(describeNonJson(text, response.status));
  }

  if (response.status === 403) {
    throw new BridgeError(
      `sd-mcp rejected the token. Set the sd_mcp_token convar on the server to match FIVEM_MCP_TOKEN.`,
    );
  }

  return payload;
}

/** Liveness probe. Deliberately separate from rpc() so it works before auth is right. */
export async function health() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);

  let response;

  try {
    response = await fetch(`${config.rpcUrl}/health`, { signal: controller.signal });
  } catch (error) {
    throw new BridgeError(describeTransportFailure(error));
  } finally {
    clearTimeout(timer);
  }

  const body = await response.text();

  try {
    return JSON.parse(body);
  } catch {
    throw new BridgeError(describeNonJson(body, response.status));
  }
}
