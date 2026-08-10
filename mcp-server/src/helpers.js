import { z } from 'zod';

import { rpc } from './rpc.js';

/**
 * Shared plumbing for every tool module: how a target is named, how a bridge
 * payload becomes readable text, and how a failure reads.
 *
 * Kept in one place because the value of these tools is largely in how legible
 * their output is, and consistency is most of legibility.
 */

export const TARGET = z
  .number()
  .int()
  .optional()
  .describe('Player server id. Omit to use the only connected player, which is the normal case on a dev box.');

/** Tools that only observe - safe to call freely and repeatedly. */
export const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

/** Tools that change live game or server state. */
export const MUTATES = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

export function text(body) {
  return { content: [{ type: 'text', text: body }] };
}

export function fail(message) {
  return { content: [{ type: 'text', text: `FAILED: ${message}` }], isError: true };
}

/**
 * Render a bridge payload for reading.
 *
 * print() output is shown above the return value because when a chunk both
 * prints and returns, the prints are usually the narrative and the return value
 * is the summary - reading them in that order matches how they were written.
 */
export function render(payload) {
  const parts = [];

  if (payload.output?.length) {
    parts.push('--- output ---', payload.output.join('\n'), '--- result ---');
  }

  if (payload.result === undefined || payload.result === null) {
    parts.push(payload.output?.length ? '(no return value)' : 'ok (no return value)');
  } else if (typeof payload.result === 'string') {
    parts.push(payload.result);
  } else {
    parts.push(JSON.stringify(payload.result, null, 2));
  }

  return parts.join('\n');
}

/** Call a bridge method and turn any outcome into a tool result. */
export async function call(method, params = {}, options = {}) {
  try {
    const payload = await rpc(method, params, options);

    if (!payload.ok) {
      const lines = [payload.error ?? 'unknown error'];

      if (payload.hint) lines.push(`hint: ${payload.hint}`);
      if (payload.known) lines.push(`known methods: ${payload.known.join(', ')}`);
      if (payload.output?.length) lines.push('', 'output before the failure:', payload.output.join('\n'));

      // A failed verb can still carry the detail that explains the failure -
      // server.batch is the important case, where `error` only counts the
      // failures and `result.results` says which call broke and why. Dropping it
      // left "1 of 3 calls failed" as the entire diagnostic.
      if (payload.result !== undefined && payload.result !== null) {
        lines.push(
          '',
          'detail:',
          typeof payload.result === 'string' ? payload.result : JSON.stringify(payload.result, null, 2),
        );
      }

      return fail(lines.join('\n'));
    }

    return text(render(payload));
  } catch (error) {
    return fail(error.message);
  }
}

/**
 * Strip keys the caller did not set.
 *
 * Zod hands back `undefined` for every optional field, and passing those on
 * turns "the caller said nothing about heading" into "the caller sent a null
 * heading" by the time it reaches Lua.
 */
export function defined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}
