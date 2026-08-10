import { config } from './config.js';

/**
 * A Chrome DevTools Protocol session against FiveM's NUI.
 *
 * FiveM's CEF instance listens on 127.0.0.1:13172 and exposes exactly one page,
 * `nui://game/ui/root.html`. Every resource with a `ui_page` is an iframe inside
 * it, served from `https://cfx-nui-<resource>/...` - about 75 of them on a normal
 * server. So one connection reaches every interface on the box.
 *
 * This is the difference between looking at the UI and querying it. Screenshots
 * (even window_capture) answer "does it look right"; this answers "does the
 * button exist, what does it say, is it visible, what did the JavaScript throw" -
 * and clicking an element here needs no window focus and steals nobody's mouse.
 *
 * The session is held open for the life of the MCP process because console
 * errors only exist while something is listening for them. Nothing else about
 * this server is stateful, and this is the reason.
 */

const RECONNECT_AFTER_MS = 1500;
const ERROR_BUFFER = 200;
const NETWORK_BUFFER = 300;

class NuiSession {
  constructor() {
    this.socket = null;
    this.connecting = null;
    this.nextId = 0;
    this.pending = new Map();
    /** frameId -> { contextId, url, resource } */
    this.contexts = new Map();
    /** executionContextId -> frameId, so an error can be blamed on a resource */
    this.contextOwners = new Map();
    this.errors = [];
    /** NUI -> Lua traffic: every RegisterNUICallback POST, with its payload. */
    this.requests = [];
    this.inFlight = new Map();
    this.connectedAt = null;
  }

  get connected() {
    return this.socket?.readyState === 1;
  }

  async endpoint() {
    const response = await fetch(`${config.nuiDebugUrl}/json/list`, { signal: AbortSignal.timeout(4000) });
    const targets = await response.json();

    // The root UI is the only page that matters; anything else CEF exposes is a
    // detached devtools window or a service worker.
    const root = targets.find((target) => target.type === 'page' && /root\.html/.test(target.url ?? '')) ?? targets[0];

    if (!root?.webSocketDebuggerUrl) throw new Error('CEF is listening but exposed no debuggable page.');

    return root.webSocketDebuggerUrl;
  }

  async connect() {
    if (this.connected) return this;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      let url;

      try {
        url = await this.endpoint();
      } catch (error) {
        throw new Error(
          `No NUI debugger at ${config.nuiDebugUrl} (${error.message}). The game must be running - this is the game's CEF, not the server's.`,
        );
      }

      await new Promise((resolve, reject) => {
        const socket = new WebSocket(url);
        const timer = setTimeout(() => reject(new Error('NUI debugger did not accept the connection')), 8000);

        socket.onopen = () => {
          clearTimeout(timer);
          this.socket = socket;
          this.connectedAt = Date.now();
          resolve();
        };

        socket.onerror = () => {
          clearTimeout(timer);
          reject(new Error('NUI debugger refused the connection'));
        };

        socket.onclose = () => {
          this.socket = null;
          this.contexts.clear();
          this.contextOwners.clear();
        };

        socket.onmessage = (event) => this.receive(event.data);
      });

      await this.send('Page.enable');
      await this.send('Runtime.enable');

      // The other half of the NUI story. Clicking a button is only useful if you
      // can see what the click sent, and a RegisterNUICallback is an ordinary
      // POST to https://<resource>/<callback> - so the payload Lua receives is
      // right here on the wire. maxPostDataSize is what makes the body arrive
      // with the request instead of having to be fetched separately.
      await this.send('Network.enable', { maxPostDataSize: 65536 });

      // Runtime.enable replays every existing context, so the map fills itself
      // in without a separate discovery pass.
      await new Promise((resolve) => setTimeout(resolve, 400));
      await this.refreshFrames();

      this.connecting = null;

      return this;
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  receive(raw) {
    let message;

    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }

    if (message.id !== undefined) {
      const resolver = this.pending.get(message.id);

      if (resolver) {
        this.pending.delete(message.id);
        resolver(message);
      }

      return;
    }

    switch (message.method) {
      case 'Runtime.executionContextCreated': {
        const context = message.params.context;
        const frameId = context.auxData?.frameId;

        if (frameId) this.contextOwners.set(context.id, frameId);

        break;
      }

      case 'Runtime.executionContextDestroyed':
        this.contextOwners.delete(message.params.executionContextId);
        break;

      case 'Runtime.executionContextsCleared':
        this.contextOwners.clear();
        this.contexts.clear();
        break;

      case 'Runtime.exceptionThrown':
        this.record('exception', message.params.exceptionDetails?.exception?.description ??
          message.params.exceptionDetails?.text ?? 'unknown exception',
          message.params.exceptionDetails?.executionContextId,
          message.params.exceptionDetails?.url,
          message.params.exceptionDetails?.lineNumber);
        break;

      case 'Runtime.consoleAPICalled': {
        if (!['error', 'warning', 'assert'].includes(message.params.type)) break;

        const text = (message.params.args ?? [])
          .map((arg) => arg.value ?? arg.description ?? arg.unserializableValue ?? arg.type)
          .join(' ');

        this.record(message.params.type, text, message.params.executionContextId);
        break;
      }

      case 'Network.requestWillBeSent': {
        const request = message.params.request ?? {};
        const url = request.url ?? '';

        // Only NUI callbacks. Every asset the interface loads - fonts, images,
        // its own bundle - goes through here too, and none of it is traffic
        // anyone is asking about.
        if (request.method !== 'POST' || !/^https?:\/\//i.test(url)) break;

        const target = url.replace(/^https?:\/\//i, '');
        const [host, ...rest] = target.split('/');
        const callback = rest.join('/');

        if (!callback) break;

        let payload = request.postData;

        try {
          if (payload) payload = JSON.parse(payload);
        } catch {
          // Not JSON: keep the raw string rather than dropping it.
        }

        const entry = {
          at: new Date().toISOString(),
          resource: host.replace(/^cfx-nui-/i, ''),
          callback,
          payload,
          status: null,
        };

        this.inFlight.set(message.params.requestId, entry);
        this.requests.push(entry);

        if (this.requests.length > NETWORK_BUFFER) {
          this.requests.splice(0, this.requests.length - NETWORK_BUFFER);
        }

        break;
      }

      case 'Network.responseReceived': {
        const entry = this.inFlight.get(message.params.requestId);

        if (entry) {
          entry.status = message.params.response?.status ?? null;
          this.inFlight.delete(message.params.requestId);
        }

        break;
      }

      default:
        break;
    }
  }

  record(kind, text, contextId, url, line) {
    const frameId = contextId !== undefined ? this.contextOwners.get(contextId) : undefined;
    const frame = frameId ? [...this.contexts.values()].find((entry) => entry.frameId === frameId) : undefined;

    // An uncaught exception often arrives with no usable execution context - it
    // outlived the frame, or CEF simply did not attach one. The stack still
    // names the file, and every NUI file is served from a URL carrying the
    // resource name, so the blame is recoverable from the text itself. Without
    // this every exception reads as "unknown", which is the one thing that makes
    // the whole tool useless.
    const fromText = String(text).match(/(?:nui:\/\/|cfx-nui-)([\w.\-]+)/)?.[1];

    this.errors.push({
      at: new Date().toISOString(),
      kind,
      resource: frame?.resource ?? fromText ?? 'unknown',
      text: String(text).slice(0, 600),
      url: url ? String(url).slice(0, 200) : frame?.url,
      line,
    });

    // Oldest out: a resource stuck in an error loop must not push out the
    // ability to see the errors that follow it.
    if (this.errors.length > ERROR_BUFFER) this.errors.splice(0, this.errors.length - ERROR_BUFFER);
  }

  async send(method, params = {}) {
    if (!this.connected) throw new Error('NUI debugger is not connected');

    const id = ++this.nextId;

    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 15000);

      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });

      this.socket.send(JSON.stringify({ id, method, params }));
    });

    if (reply.error) throw new Error(`${method}: ${reply.error.message}`);

    return reply.result;
  }

  /**
   * Rebuild the frame map.
   *
   * Resources restart, and every restart replaces the iframe and its execution
   * context, so a map cached from five minutes ago points at contexts that no
   * longer exist. Cheap enough to redo per call.
   */
  async refreshFrames() {
    const { frameTree } = await this.send('Page.getFrameTree');
    const found = new Map();

    const walk = (node) => {
      const frame = node.frame;
      const contextId = [...this.contextOwners.entries()].find(([, frameId]) => frameId === frame.id)?.[0];

      found.set(frame.id, {
        frameId: frame.id,
        contextId,
        url: frame.url,
        resource: resourceFromUrl(frame.url) ?? resourceFromUrl(frame.securityOrigin) ?? null,
      });

      for (const child of node.childFrames ?? []) walk(child);
    };

    walk(frameTree);

    this.contexts = found;

    return found;
  }

  /** Find the frame belonging to a resource, refreshing the map if needed. */
  async frameFor(resource) {
    await this.connect();

    const wanted = resource.toLowerCase();
    let match = [...this.contexts.values()].find((frame) => frame.resource?.toLowerCase() === wanted);

    if (!match?.contextId) {
      await this.refreshFrames();
      match = [...this.contexts.values()].find((frame) => frame.resource?.toLowerCase() === wanted);
    }

    if (!match) {
      const known = [...this.contexts.values()].map((frame) => frame.resource).filter(Boolean).sort();

      throw new Error(
        `No NUI frame for ${resource}. Loaded interfaces: ${known.slice(0, 40).join(', ')}${known.length > 40 ? ', …' : ''}`,
      );
    }

    if (!match.contextId) {
      throw new Error(`${resource}'s frame exists but has no live JavaScript context - the resource may be mid-restart.`);
    }

    return match;
  }

  /** Evaluate an expression inside a resource's NUI and return its value. */
  async evaluate(resource, expression, options = {}) {
    const frame = await this.frameFor(resource);

    const result = await this.send('Runtime.evaluate', {
      expression,
      contextId: frame.contextId,
      returnByValue: true,
      awaitPromise: true,
      // Marks the call as user-initiated, which some UI frameworks require
      // before they will treat a synthesised click as real.
      userGesture: options.userGesture !== false,
      timeout: options.timeoutMs ?? 5000,
    });

    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'evaluation threw',
      );
    }

    return { resource, url: frame.url, value: result.result?.value, type: result.result?.type };
  }

  /** Every loaded interface, with whether it is actually showing. */
  async list() {
    await this.connect();
    await this.refreshFrames();

    const out = [];

    for (const frame of this.contexts.values()) {
      if (!frame.resource || !frame.contextId) continue;

      let visible = null;
      let title = null;

      try {
        // Whether an iframe is displayed says nothing: FiveM leaves all 75 of
        // them mounted, and most React NUIs keep a full-viewport root div that
        // is merely empty when closed. So this counts elements that would
        // actually put ink on the screen - text, a background, an image - inside
        // the viewport. An interface with none of those is not showing,
        // whatever its root element claims.
        const probe = await this.evaluate(
          frame.resource,
          `(() => {
            const body = document.body;
            if (!body) return JSON.stringify({ visible: false, painted: 0 });

            let painted = 0;
            const nodes = body.querySelectorAll('*');

            for (let i = 0; i < nodes.length && i < 3000 && painted < 3; i++) {
              const el = nodes[i];
              const box = el.getBoundingClientRect();

              if (box.width < 3 || box.height < 3) continue;
              if (box.bottom < 0 || box.right < 0 || box.top > innerHeight || box.left > innerWidth) continue;

              const s = getComputedStyle(el);
              if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) continue;

              const opaque = s.backgroundColor && !/rgba\\(0, 0, 0, 0\\)|transparent/.test(s.backgroundColor);
              const ink = (el.innerText || '').trim().length > 0 || opaque ||
                          s.backgroundImage !== 'none' || ['IMG', 'CANVAS', 'SVG', 'VIDEO'].includes(el.tagName);

              if (ink) painted++;
            }

            return JSON.stringify({ visible: painted > 0, painted, title: document.title || null });
          })()`,
          { userGesture: false, timeoutMs: 2500 },
        );

        const parsed = JSON.parse(probe.value);

        visible = parsed.visible;
        title = parsed.title;
      } catch {
        visible = null;
      }

      out.push({ resource: frame.resource, url: frame.url, visible, title });
    }

    out.sort((a, b) => Number(b.visible) - Number(a.visible) || a.resource.localeCompare(b.resource));

    return out;
  }

  drainRequests(drain = false, resource) {
    const kept = resource ? this.requests.filter((entry) => entry.resource === resource) : [...this.requests];

    if (drain) this.requests = resource ? this.requests.filter((entry) => entry.resource !== resource) : [];

    return kept;
  }

  drainErrors(drain = false, level) {
    const kept = level ? this.errors.filter((entry) => entry.kind === level) : [...this.errors];

    if (drain) this.errors = level ? this.errors.filter((entry) => entry.kind !== level) : [];

    return kept;
  }
}

/** `https://cfx-nui-sd-phone/web/build/index.html` -> `sd-phone`. */
function resourceFromUrl(url) {
  if (!url) return null;

  const nui = url.match(/cfx-nui-([\w.\-]+)/i);
  if (nui) return nui[1];

  // Older resources are served as a bare relative path: `chat/dist/ui.html`.
  const relative = url.match(/^([\w.\-]+)\/[\w./\-]+\.html/i);
  if (relative) return relative[1];

  return null;
}

export const nui = new NuiSession();

/** Reconnect helper: CEF drops the socket when the game restarts its UI. */
export async function withNui(action) {
  try {
    await nui.connect();

    return await action(nui);
  } catch (error) {
    if (!/not connected|closed|ECONNREFUSED/i.test(error.message)) throw error;

    await new Promise((resolve) => setTimeout(resolve, RECONNECT_AFTER_MS));
    await nui.connect();

    return action(nui);
  }
}
