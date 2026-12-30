/**
 * Zero-dependency MCP stdio JSON-RPC 2.0 server transport.
 * Supports both newline-delimited JSON-RPC (MCP 2024-11-05 / 2025-03-26 / 2025-06-18)
 * and Content-Length framed JSON-RPC transparently.
 */
const SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export class McpStdioServer {
  /**
   * @param {{
   *   name: string;
   *   version: string;
   *   instructions?: string;
   *   listTools: () => Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
   *   callTool: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
   *   onClose?: () => Promise<void> | void;
   *   input?: NodeJS.ReadableStream;
   *   output?: NodeJS.WritableStream;
   * }} options
   */
  constructor(options) {
    this.options = options;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.buffer = Buffer.alloc(0);
    this.useContentLength = false;
    this.closed = false;
    this.inFlight = new Map();
  }

  start() {
    this.input.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      this.buffer = Buffer.concat([this.buffer, buf]);
      this.drain();
    });
    this.input.on('end', () => void this.close());
    this.input.on('close', () => void this.close());
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const ctrl of this.inFlight.values()) ctrl.abort();
    this.inFlight.clear();
    await this.options.onClose?.();
  }

  send(msg) {
    if (this.closed) return;
    const json = JSON.stringify(msg);
    if (this.useContentLength) {
      const len = Buffer.byteLength(json, 'utf8');
      this.output.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      this.output.write(json + '\n');
    }
  }

  drain() {
    while (this.buffer.length > 0) {
      // Strip leading CR/LF whitespace between messages
      let start = 0;
      while (start < this.buffer.length && (this.buffer[start] === 0x0a || this.buffer[start] === 0x0d)) start++;
      if (start > 0) this.buffer = this.buffer.subarray(start);
      if (this.buffer.length === 0) return;

      // Detect Content-Length header vs newline-delimited JSON
      const headPreview = this.buffer.subarray(0, Math.min(this.buffer.length, 32)).toString('ascii');
      if (/^Content-Length:/i.test(headPreview)) {
        this.useContentLength = true;
        const sepIdx = this.buffer.indexOf('\r\n\r\n');
        const altIdx = sepIdx === -1 ? this.buffer.indexOf('\n\n') : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx : altIdx;
        const sepLen = sepIdx !== -1 ? 4 : 2;
        if (headerEnd === -1) return;
        const headerText = this.buffer.subarray(0, headerEnd).toString('ascii');
        const m = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!m) {
          this.buffer = this.buffer.subarray(headerEnd + sepLen);
          continue;
        }
        const bodyLen = Number(m[1]);
        const total = headerEnd + sepLen + bodyLen;
        if (this.buffer.length < total) return;
        const raw = this.buffer.subarray(headerEnd + sepLen, total).toString('utf8');
        this.buffer = this.buffer.subarray(total);
        this.dispatchRaw(raw);
      } else {
        const nl = this.buffer.indexOf(0x0a);
        if (nl === -1) return;
        const line = this.buffer.subarray(0, nl).toString('utf8').replace(/\r$/, '');
        this.buffer = this.buffer.subarray(nl + 1);
        if (line.trim()) this.dispatchRaw(line);
      }
    }
  }

  dispatchRaw(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    void this.handleMessage(msg);
  }

  async handleMessage(msg) {
    const { id, method, params } = msg;
    const hasId = id !== undefined && id !== null;

    if (method === 'notifications/cancelled') {
      const reqId = params?.requestId;
      const ctrl = this.inFlight.get(reqId);
      if (ctrl) ctrl.abort();
      return;
    }
    if (!method || !hasId) {
      // Notification (e.g. notifications/initialized) — no response
      return;
    }

    const ctrl = new AbortController();
    this.inFlight.set(id, ctrl);
    try {
      let result;
      if (method === 'initialize') {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0];
        result = {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: this.options.name,
            version: this.options.version,
          },
          ...(this.options.instructions ? { instructions: this.options.instructions } : {}),
        };
      } else if (method === 'ping') {
        result = {};
      } else if (method === 'tools/list') {
        result = { tools: this.options.listTools() };
      } else if (method === 'tools/call') {
        const toolName = String(params?.name ?? '');
        const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        result = await this.options.callTool(toolName, toolArgs, ctrl.signal);
      } else if (method === 'resources/list') {
        result = { resources: [] };
      } else if (method === 'prompts/list') {
        result = { prompts: [] };
      } else {
        this.send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        return;
      }
      this.send({ jsonrpc: '2.0', id, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.send({ jsonrpc: '2.0', id, error: { code: -32603, message } });
    } finally {
      this.inFlight.delete(id);
    }
  }
}
