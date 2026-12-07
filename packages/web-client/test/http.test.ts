/**
 * httpSegmentDownloader (§5.4/§5.5): the direct endpoint carries host
 * auth + X-Syncular-Scopes; the signed-URL fetch carries NOTHING — the
 * URL is the entire grant, and configured host headers MUST NOT leak to
 * CDN hosts. Failures map to a retryable client error (re-pull
 * recovers); there is no fall-through logic here (that rule lives in
 * the client core).
 */
import { describe, expect, test } from 'bun:test';
import {
  ClientSyncError,
  HeaderRefusal,
  type HeaderSource,
  httpSegmentDownloader,
  httpBlobTransport,
  httpSyncTransport,
  httpRemoteOperationTransport,
  webSocketRealtimeConnector,
  webSocketRemoteOperationConnector,
} from '../src/index';

interface SeenRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
}

function fakeFetch(status = 200) {
  const seen: SeenRequest[] = [];
  const doFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [key, value] of new Headers(init?.headers)) {
      headers[key] = value;
    }
    seen.push({ url: String(input), headers });
    return new Response(status === 200 ? new Uint8Array([1, 2, 3]) : null, {
      status,
    });
  }) as typeof fetch;
  return { seen, doFetch };
}

describe('httpSegmentDownloader', () => {
  test('direct endpoint sends scopes header plus configured host auth', async () => {
    const { seen, doFetch } = fakeFetch();
    const downloader = httpSegmentDownloader('https://host/segments', {
      fetch: doFetch,
      headers: { authorization: 'Bearer host-token' },
    });
    await downloader({
      segmentId: 'sha256:ab',
      table: 'tasks',
      requestedScopesJson: '{"project_id":["p1"]}',
    });
    expect(seen[0]?.url).toBe('https://host/segments/sha256%3Aab');
    expect(seen[0]?.headers['x-syncular-scopes']).toBe('{"project_id":["p1"]}');
    expect(seen[0]?.headers.authorization).toBe('Bearer host-token');
  });

  test('a body streamed in chunks arrives as one buffer of its length', async () => {
    const chunks = [
      new Uint8Array([1, 2]),
      new Uint8Array([3]),
      new Uint8Array([4, 5, 6]),
    ];
    const downloader = httpSegmentDownloader('https://host/segments', {
      fetch: (async (_input: URL | RequestInfo, _init?: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            },
          }),
        )) as typeof fetch,
    });
    const bytes = await downloader({
      segmentId: 'sha256:ab',
      table: 'tasks',
      requestedScopesJson: '{}',
    });
    expect([...bytes]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(bytes.buffer.byteLength).toBe(6);
  });

  test('a headers function is read on every request', async () => {
    const { seen, doFetch } = fakeFetch();
    let token = 'first';
    const downloader = httpSegmentDownloader('https://host/segments', {
      fetch: doFetch,
      headers: () => ({ authorization: `Bearer ${token}` }),
    });
    const request = {
      segmentId: 'sha256:ab',
      table: 'tasks',
      requestedScopesJson: '{}',
    };
    await downloader(request);
    token = 'second';
    await downloader(request);
    await downloader.fetchUrl?.('https://cdn.example/x');
    expect(seen.map((entry) => entry.headers.authorization)).toEqual([
      'Bearer first',
      'Bearer second',
      undefined,
    ]);
  });

  test('fetchUrl exists (advertises bit 3) and sends NO headers (§5.4)', async () => {
    const { seen, doFetch } = fakeFetch();
    const downloader = httpSegmentDownloader('https://host/segments', {
      fetch: doFetch,
      headers: { authorization: 'Bearer host-token' },
    });
    expect(typeof downloader.fetchUrl).toBe('function');
    const bytes = await downloader.fetchUrl?.(
      'https://cdn.example/segments/sha256:ab?st=tok',
    );
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
    expect(seen[0]?.url).toBe('https://cdn.example/segments/sha256:ab?st=tok');
    // The URL is the entire grant: no host auth, no scopes header.
    expect(seen[0]?.headers).toEqual({});
  });

  test('a non-success URL fetch is a retryable client error, never a detour', async () => {
    const { seen, doFetch } = fakeFetch(403);
    const downloader = httpSegmentDownloader('https://host/segments', {
      fetch: doFetch,
    });
    await expect(
      downloader.fetchUrl?.('https://cdn.example/x'),
    ).rejects.toThrow(ClientSyncError);
    // Exactly one request: the downloader never touched the direct
    // endpoint on failure (§5.4 — descriptor invalidated, re-pull).
    expect(seen).toHaveLength(1);
  });
  for (const signed of [false, true]) {
    for (const bodyFailure of [false, true]) {
      test(`segment failure has a code and structured evidence (signed=${signed}, body=${bodyFailure})`, async () => {
        let calls = 0;
        const cause = new TypeError(
          'https://user:password@cdn.example/secret-path?secret-query#secret-fragment',
        );
        const downloader = httpSegmentDownloader('https://host/segments', {
          fetch: Object.assign(
            async () => {
              calls++;
              if (!bodyFailure) throw cause;
              return new Response(
                new ReadableStream({
                  start(controller) {
                    controller.error(cause);
                  },
                }),
              );
            },
            { preconnect: fetch.preconnect },
          ),
        });
        const operation = signed
          ? downloader.fetchUrl!(
              'https://user:password@cdn.example/image?signature=secret#grant',
            )
          : downloader({
              segmentId: 'sha256:test',
              table: 'tasks',
              requestedScopesJson: '{}',
            });
        await expect(operation).rejects.toMatchObject({
          code: 'sync.transport_failed',
          retryable: true,
          message: 'segment transfer failed',
          details: {
            causeKind: bodyFailure ? 'body' : 'network',
            ...(bodyFailure ? { httpStatus: 200 } : {}),
          },
        });
        expect(calls).toBe(1);
      });
    }
    test(`HTTP failure retains only status and kind (signed=${signed})`, async () => {
      const { seen, doFetch } = fakeFetch(403);
      const downloader = httpSegmentDownloader('/segments', { fetch: doFetch });
      await expect(
        signed
          ? downloader.fetchUrl!('https://cdn.example/image?signature=secret')
          : downloader({
              segmentId: 'sha256:test',
              table: 'tasks',
              requestedScopesJson: '{}',
            }),
      ).rejects.toMatchObject({
        code: 'sync.transport_failed',
        retryable: signed,
        details: {
          causeKind: 'status',
          httpStatus: 403,
        },
      });
      expect(seen).toHaveLength(1);
    });
  }

  test('direct endpoint retains the server error identity and retry policy', async () => {
    const downloader = httpSegmentDownloader('/segments', {
      fetch: Object.assign(
        async () =>
          Response.json(
            {
              code: 'sync.forbidden',
              message: 'scope grant refused',
              retryable: false,
            },
            { status: 403 },
          ),
        { preconnect: fetch.preconnect },
      ),
    });
    await expect(
      downloader({
        segmentId: 'sha256:test',
        table: 'tasks',
        requestedScopesJson: '{}',
      }),
    ).rejects.toMatchObject({
      code: 'sync.forbidden',
      message: 'scope grant refused',
      retryable: false,
      details: { causeKind: 'status', httpStatus: 403 },
    });
  });
});

describe('WebSocket connectors', () => {
  test('reject a socket that closes before opening', async () => {
    class ClosedBeforeOpenWebSocket {
      static latest: ClosedBeforeOpenWebSocket | undefined;
      binaryType = 'blob';
      onclose: (() => void) | null = null;

      constructor(_url: string) {
        ClosedBeforeOpenWebSocket.latest = this;
      }

      send(): void {}
      close(): void {}
    }

    const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    Object.defineProperty(globalThis, 'WebSocket', {
      configurable: true,
      value: ClosedBeforeOpenWebSocket,
    });
    try {
      for (const connect of [
        webSocketRealtimeConnector('wss://example.test/realtime'),
        webSocketRemoteOperationConnector(
          'wss://example.test/operations/realtime',
        ),
      ]) {
        const pending = connect({
          onText: () => undefined,
          onBinary: () => undefined,
          onMessage: () => undefined,
        });
        ClosedBeforeOpenWebSocket.latest?.onclose?.();
        await expect(pending).rejects.toMatchObject({
          code: 'sync.transport_failed',
        });
      }
    } finally {
      if (original === undefined) {
        Reflect.deleteProperty(globalThis, 'WebSocket');
      } else {
        Object.defineProperty(globalThis, 'WebSocket', original);
      }
    }
  });
});

for (const signed of [false, true]) {
  test(`segment transfer emits intermediate bytes before completion (signed=${signed})`, async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetcher = Object.assign(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
            },
          }),
        ),
      { preconnect: fetch.preconnect },
    );
    const downloader = httpSegmentDownloader('https://host/segments', {
      fetch: fetcher,
    });
    const updates: number[] = [];
    const intermediate = Promise.withResolvers<void>();
    const onProgress = (bytes: number) => {
      updates.push(bytes);
      intermediate.resolve();
    };
    let finished = false;
    const operation = signed
      ? downloader.fetchUrl!('https://cdn/image', onProgress)
      : downloader({
          segmentId: 'sha256:test',
          table: 'tasks',
          requestedScopesJson: '{}',
          onProgress,
        });
    const done = operation.then((bytes) => {
      finished = true;
      return bytes;
    });
    stream!.enqueue(new Uint8Array(64 * 1024));
    await intermediate.promise;
    expect(finished).toBe(false);
    expect(updates).toEqual([64 * 1024]);
    stream!.enqueue(new Uint8Array(17));
    stream!.close();
    expect((await done).byteLength).toBe(64 * 1024 + 17);
    expect(updates).toEqual([64 * 1024, 64 * 1024 + 17]);
  });
}

describe('transfer error privacy', () => {
  const capability =
    'https://user:password@cdn.example/secret-path?secret-query=value#secret-fragment';
  for (const signed of [false, true]) {
    for (const body of [false, true]) {
      for (const kind of ['typed', 'timeout', 'abort', 'opaque'] as const) {
        test(`segment sanitizes every injected exception (signed=${signed}, body=${body}, kind=${kind})`, async () => {
          const cause =
            kind === 'typed'
              ? new ClientSyncError('blob.not_found', capability, false, {
                  url: capability,
                  causeMessage: capability,
                })
              : kind === 'timeout'
                ? new DOMException(capability, 'TimeoutError')
                : kind === 'abort'
                  ? new DOMException(capability, 'AbortError')
                  : {
                      toString: () => {
                        throw new Error('must never stringify a cause');
                      },
                    };
          if (cause instanceof Error) cause.cause = new Error(capability);
          const downloader = httpSegmentDownloader(capability, {
            fetch: Object.assign(
              async () => {
                if (!body) throw cause;
                return new Response(
                  new ReadableStream({
                    start(controller) {
                      controller.error(cause);
                    },
                  }),
                );
              },
              { preconnect: fetch.preconnect },
            ),
          });
          const pending = signed
            ? downloader.fetchUrl!(capability)
            : downloader({
                segmentId: 'sha256:test',
                requestedScopesJson: '{}',
                table: 'tasks',
              });
          let caught: unknown;
          try {
            await pending;
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(ClientSyncError);
          if (!(caught instanceof ClientSyncError))
            throw new Error('expected transfer error');
          expect(caught.code).toBe('sync.transport_failed');
          expect(caught.message).toBe('segment transfer failed');
          expect(caught.retryable).toBe(true);
          expect(caught.details).toEqual({
            causeKind:
              kind === 'timeout'
                ? 'timeout'
                : kind === 'abort'
                  ? 'aborted'
                  : body
                    ? 'body'
                    : 'unknown',
            ...(body ? { httpStatus: 200 } : {}),
          });
          expect(caught.cause).toBeUndefined();
          expect(JSON.stringify(caught)).not.toContain('secret');
          expect(JSON.stringify(caught)).not.toContain('password');
        });
      }
    }
  }

  for (const body of [false, true]) {
    for (const operation of [
      'sync',
      'remote',
      'blob',
      'signed_blob',
      'signed_put',
      'grant',
    ] as const) {
      if (body && operation === 'signed_put') continue;
      test(`${operation} sanitizes injected ${body ? 'body' : 'network'} failures`, async () => {
        const cause = new ClientSyncError('blob.not_found', capability, false, {
          path: '/secret-path',
        });
        const doFetch = Object.assign(
          async () => {
            if (!body) throw cause;
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(cause);
                },
              }),
              {
                headers:
                  operation === 'grant'
                    ? { 'content-type': 'application/json' }
                    : {},
              },
            );
          },
          { preconnect: fetch.preconnect },
        );
        const options = { fetch: doFetch };
        const blobs = httpBlobTransport(capability, options);
        const pending =
          operation === 'sync'
            ? httpSyncTransport(capability, options)(new Uint8Array())
            : operation === 'remote'
              ? httpRemoteOperationTransport(
                  capability,
                  options,
                )(new Uint8Array())
              : operation === 'blob'
                ? blobs.download('sha256:test')
                : operation === 'signed_blob'
                  ? blobs.fetchUrl!(capability)
                  : operation === 'signed_put'
                    ? blobs.uploadToUrl!(
                        `sha256:${'0'.repeat(64)}`,
                        capability,
                        new Uint8Array(),
                      )
                    : blobs.uploadGrant!('sha256:test', 0);
        let caught: unknown;
        try {
          await pending;
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(ClientSyncError);
        if (!(caught instanceof ClientSyncError))
          throw new Error('expected transfer error');
        expect(caught.code).toBe('sync.transport_failed');
        expect(caught.details).toEqual({
          causeKind: body ? 'body' : 'unknown',
          ...(body ? { httpStatus: 200 } : {}),
        });
        expect(caught.cause).toBeUndefined();
        expect(JSON.stringify(caught)).not.toContain('secret');
        expect(JSON.stringify(caught)).not.toContain('password');
      });
    }
  }

  test('only an actual blob endpoint 404 establishes absence', async () => {
    for (const status of [401, 403, 404, 429, 503]) {
      const { doFetch } = fakeFetch(status);
      const blobs = httpBlobTransport(capability, { fetch: doFetch });
      await expect(blobs.download('sha256:test')).rejects.toMatchObject({
        code:
          status === 404
            ? 'blob.not_found'
            : status === 403
              ? 'blob.forbidden'
              : status === 401
                ? 'sync.auth_required'
                : 'sync.transport_failed',
        details: { causeKind: 'status', httpStatus: status },
      });
      await expect(blobs.fetchUrl!(capability)).rejects.toMatchObject({
        code: 'sync.transport_failed',
        details: { causeKind: 'status', httpStatus: status },
      });
    }
    const blobs = httpBlobTransport(capability, {
      fetch: Object.assign(
        async () => {
          throw new TypeError(`HTTP 404 ${capability}`);
        },
        { preconnect: fetch.preconnect },
      ),
    });
    await expect(blobs.download('sha256:test')).rejects.toMatchObject({
      code: 'sync.transport_failed',
      details: { causeKind: 'network' },
    });
  });
});

test('a non-404 catalog body cannot claim that a blob is absent', async () => {
  for (const status of [401, 403, 500]) {
    const blobs = httpBlobTransport('/blobs', {
      fetch: Object.assign(
        async () =>
          Response.json(
            {
              code: 'blob.not_found',
              message: 'misclassified response',
              retryable: false,
            },
            { status },
          ),
        { preconnect: fetch.preconnect },
      ),
    });
    await expect(blobs.download('sha256:test')).rejects.toMatchObject({
      code:
        status === 401
          ? 'sync.auth_required'
          : status === 403
            ? 'blob.forbidden'
            : 'sync.transport_failed',
      message: 'HTTP request failed',
      retryable: status >= 500 || status === 401,
      details: { causeKind: 'status', httpStatus: status },
    });
  }
});

test('synchronous websocket exceptions never expose the request or their cause', async () => {
  const capability =
    'wss://user:password@host/secret-path?secret-query#secret-fragment';
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  let failConstructor = true;
  class ThrowingWebSocket {
    binaryType = 'arraybuffer';
    onopen: (() => void) | null = null;
    onmessage: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    constructor() {
      if (failConstructor)
        throw new ClientSyncError('blob.not_found', capability, false);
      queueMicrotask(() => this.onopen?.());
    }
    send() {
      throw new Error(capability);
    }
    close() {
      throw new Error(capability);
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    value: ThrowingWebSocket,
  });
  try {
    for (const remote of [false, true]) {
      failConstructor = true;
      const pending = remote
        ? webSocketRemoteOperationConnector(capability)({ onMessage() {} })
        : webSocketRealtimeConnector(capability)({
            onText() {},
            onBinary() {},
          });
      await expect(pending).rejects.toMatchObject({
        code: 'sync.transport_failed',
        message: 'realtime socket failed to connect',
        details: { causeKind: 'unknown' },
      });
      failConstructor = false;
      if (remote) {
        const connection = await webSocketRemoteOperationConnector(capability)({
          onMessage() {},
        });
        expect(() => connection.send(new Uint8Array())).toThrow(
          'realtime send failed',
        );
        expect(() => connection.close()).toThrow('realtime close failed');
      } else {
        const connection = await webSocketRealtimeConnector(capability)({
          onText() {},
          onBinary() {},
        });
        expect(() => connection.send('hello')).toThrow('realtime send failed');
        expect(() => connection.sendBytes?.(new Uint8Array())).toThrow(
          'realtime send failed',
        );
        expect(() => connection.close()).toThrow('realtime close failed');
      }
    }
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'WebSocket');
    else Object.defineProperty(globalThis, 'WebSocket', original);
  }
});

test('a throwing remote operation socket close notifies once', async () => {
  class ThrowingCloseSocket {
    static latest: ThrowingCloseSocket | undefined;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor() {
      ThrowingCloseSocket.latest = this;
    }

    close() {
      throw new Error('socket close failed');
    }
  }

  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', {
    configurable: true,
    value: ThrowingCloseSocket,
  });
  try {
    let closes = 0;
    const pending = webSocketRemoteOperationConnector('wss://host/realtime')({
      onMessage() {},
      onClose: () => {
        closes++;
      },
    });
    const socket = ThrowingCloseSocket.latest;
    if (socket === undefined) throw new Error('expected a socket');
    socket.onerror?.();
    expect(closes).toBe(1);
    socket.onclose?.();
    expect(closes).toBe(1);
    await expect(pending).rejects.toMatchObject({
      code: 'sync.transport_failed',
    });
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'WebSocket');
    else Object.defineProperty(globalThis, 'WebSocket', original);
  }
});

test('a 404 body establishes blob absence only on the blob download endpoint', async () => {
  const options = {
    fetch: Object.assign(
      async () => Response.json({ code: 'blob.not_found' }, { status: 404 }),
      { preconnect: fetch.preconnect },
    ),
  };
  const blobs = httpBlobTransport('/blobs', options);
  await expect(blobs.download('sha256:test')).rejects.toMatchObject({
    code: 'blob.not_found',
  });
  const attempts = [
    () => httpSyncTransport('/sync', options)(new Uint8Array()),
    () =>
      httpRemoteOperationTransport('/operations', options)(new Uint8Array()),
    () =>
      httpSegmentDownloader(
        '/segments',
        options,
      )({
        segmentId: 'sha256:test',
        table: 'tasks',
        requestedScopesJson: '{}',
      }),
    () => blobs.upload('sha256:test', new Uint8Array()),
    () => blobs.fetchUrl!('https://signed-url'),
  ];
  for (const attempt of attempts) {
    await expect(attempt()).rejects.toMatchObject({
      code: 'sync.transport_failed',
    });
  }
});

test('a JSON blob body without a url returns its bytes', async () => {
  const inline = new TextEncoder().encode('{"note":"inline, no url"}');
  const blobs = httpBlobTransport('/blobs', {
    fetch: Object.assign(
      async () =>
        new Response(inline, {
          headers: { 'Content-Type': 'application/json' },
        }),
      { preconnect: fetch.preconnect },
    ),
  });
  const response = await blobs.download('sha256:test');
  expect(response.kind).toBe('bytes');
  if (response.kind !== 'bytes') throw new Error('expected inline bytes');
  expect(new TextDecoder().decode(response.bytes)).toBe(
    '{"note":"inline, no url"}',
  );
});

test('a presigned blob envelope still returns its url', async () => {
  const blobs = httpBlobTransport('/blobs', {
    fetch: Object.assign(
      async () =>
        Response.json({
          url: 'https://cdn.test/blob?sig=1',
          urlExpiresAtMs: 1_750_000_000_500,
        }),
      { preconnect: fetch.preconnect },
    ),
  });
  expect(await blobs.download('sha256:test')).toEqual({
    kind: 'url',
    url: 'https://cdn.test/blob?sig=1',
    urlExpiresAtMs: 1_750_000_000_500,
  });
});

test('an HTTP error body keeps its code, recommendedAction and details', async () => {
  const transport = httpSyncTransport('https://host/sync', {
    fetch: Object.assign(
      async () =>
        Response.json(
          {
            code: 'sync.invalid_client_id',
            category: 'invalid-request',
            retryable: false,
            recommendedAction: 'resetClientId',
            message: 'clientId is bound to a different actor in this partition',
            details: { actorId: 'actor-b' },
          },
          { status: 400 },
        ),
      { preconnect: fetch.preconnect },
    ),
  });
  const caught = await transport(new Uint8Array()).catch(
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(ClientSyncError);
  if (!(caught instanceof ClientSyncError)) throw caught;
  expect(caught.code).toBe('sync.invalid_client_id');
  expect(caught.recommendedAction).toBe('resetClientId');
  expect(caught.retryable).toBe(false);
  expect(caught.details).toEqual({
    actorId: 'actor-b',
    causeKind: 'status',
    httpStatus: 400,
  });
});

/** A finite body of `chunks` 8-byte chunks that counts how often it is pulled. */
function countedBody(chunks: number) {
  const counter = { pulls: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        counter.pulls += 1;
        if (counter.pulls > chunks) controller.close();
        else controller.enqueue(new Uint8Array(8));
      },
    },
    { highWaterMark: 0 },
  );
  return { counter, body };
}

for (const signed of [false, true]) {
  test(`a segment body stops being read past its byteLength (signed=${signed})`, async () => {
    const { counter, body } = countedBody(1000);
    const downloader = httpSegmentDownloader('https://host/segments', {
      fetch: Object.assign(async () => new Response(body), {
        preconnect: fetch.preconnect,
      }),
    });
    const bytes = await (signed
      ? downloader.fetchUrl!('https://cdn/image', undefined, undefined, 10)
      : downloader({
          segmentId: 'sha256:test',
          table: 'tasks',
          requestedScopesJson: '{}',
          byteLength: 10,
        }));
    // Two chunks pass the declared 10 bytes; the client core rejects them.
    expect(bytes.byteLength).toBe(16);
    expect(counter.pulls).toBe(2);
  });
}

test('a blob body stops being read past the declared byteLength', async () => {
  const inline = countedBody(1000);
  const signed = countedBody(1000);
  const blobs = httpBlobTransport('/blobs', {
    fetch: Object.assign(
      async (input: URL | RequestInfo) =>
        new Response(
          String(input).startsWith('/blobs') ? inline.body : signed.body,
        ),
      { preconnect: fetch.preconnect },
    ),
  });
  const response = await blobs.download('sha256:test', 10);
  if (response.kind !== 'bytes') throw new Error('expected inline bytes');
  expect(response.bytes.byteLength).toBe(16);
  expect(inline.counter.pulls).toBe(2);
  expect((await blobs.fetchUrl!('https://cdn/blob', 10)).byteLength).toBe(16);
  expect(signed.counter.pulls).toBe(2);
});

test('a presigned blob PUT sends the blob id digest without hashing the body (§5.9.3)', async () => {
  const { seen, doFetch } = fakeFetch();
  const blobs = httpBlobTransport('/blobs', { fetch: doFetch });
  const url = 'https://store/put?X-Amz-Signature=x';
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let hashes = 0;
  crypto.subtle.digest = (algorithm, data) => {
    hashes += 1;
    return digest(algorithm, data);
  };
  try {
    await expect(blobs.uploadToUrl!('sha256:AB', url, bytes)).rejects.toThrow(
      'the blob id is not a sha256 blob id',
    );
    // The blob id's digest differs from SHA-256 of the body.
    await blobs.uploadToUrl!(`sha256:${'ab'.repeat(32)}`, url, bytes);
  } finally {
    crypto.subtle.digest = digest;
  }
  expect(hashes).toBe(0);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.headers['x-amz-checksum-sha256']).toBe(
    'q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s=',
  );
  expect(seen[0]?.headers.authorization).toBeUndefined();
});

describe('the header source (§1.1)', () => {
  // A host that accepts one bearer and answers 401 to any other.
  function authHost(accepted: () => string) {
    const presented: (string | undefined)[] = [];
    const doFetch = (async (_input: URL | RequestInfo, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get('authorization');
      presented.push(authorization ?? undefined);
      return authorization === `Bearer ${accepted()}`
        ? new Response(new Uint8Array([1]))
        : Response.json(
            { code: 'sync.auth_required', message: 'auth', retryable: true },
            { status: 401 },
          );
    }) as typeof fetch;
    return { presented, doFetch };
  }

  test('a 401 asks the source again with the refused headers and retries once', async () => {
    let valid = 'one';
    const { presented, doFetch } = authHost(() => valid);
    const asked: (string | undefined)[] = [];
    const transport = httpSyncTransport('https://host/sync', {
      fetch: doFetch,
      headers: (rejected) => {
        asked.push(rejected?.authorization);
        return { authorization: `Bearer ${rejected ? valid : 'one'}` };
      },
    });
    await transport(new Uint8Array([0]));
    valid = 'two';
    await transport(new Uint8Array([0]));
    expect(presented).toEqual(['Bearer one', 'Bearer one', 'Bearer two']);
    expect(asked).toEqual([undefined, undefined, 'Bearer one']);
  });

  test('a failed 401 body cancellation still renews and retries', async () => {
    let canceled = false;
    const refused = new Response(
      new ReadableStream({
        cancel() {
          canceled = true;
          throw new Error('response body cancellation failed');
        },
      }),
      { status: 401 },
    );
    const transport = httpSyncTransport('https://host/sync', {
      headers: (rejected) => ({ authorization: rejected ? 'fresh' : 'stale' }),
      fetch: Object.assign(
        async (_input: URL | RequestInfo, init?: RequestInit) =>
          new Headers(init?.headers).get('authorization') === 'fresh'
            ? new Response(new Uint8Array([9]))
            : refused,
        { preconnect: fetch.preconnect },
      ),
    });
    expect(await transport(new Uint8Array())).toEqual(new Uint8Array([9]));
    expect(canceled).toBe(true);
  });

  test('a source that renews to a refused token gives two requests, then sync.auth_required', async () => {
    const { presented, doFetch } = authHost(() => 'valid');
    const transport = httpSyncTransport('https://host/sync', {
      fetch: doFetch,
      headers: () => ({ authorization: 'Bearer stale' }),
    });
    await expect(transport(new Uint8Array([0]))).rejects.toMatchObject({
      code: 'sync.auth_required',
      retryable: true,
    });
    expect(presented).toEqual(['Bearer stale', 'Bearer stale']);
  });

  test('concurrent requests share one source call, across transports on that source', async () => {
    const { presented, doFetch } = authHost(() => 'valid');
    let calls = 0;
    let answer: (headers: Record<string, string>) => void = () => {};
    const headers = () => {
      calls += 1;
      return new Promise<Record<string, string>>((resolve) => {
        answer = resolve;
      });
    };
    const sync = httpSyncTransport('https://host/sync', {
      fetch: doFetch,
      headers,
    });
    const blobs = httpBlobTransport('https://host/blobs', {
      fetch: doFetch,
      headers,
    });
    const pending = Promise.all([
      sync(new Uint8Array([0])),
      sync(new Uint8Array([0])),
      blobs.upload('sha256:ab', new Uint8Array([1])),
    ]);
    // Let every request reach the shared flight before it settles.
    for (let i = 0; i < 4; i++) await Promise.resolve();
    answer({ authorization: 'Bearer valid' });
    await pending;
    expect(calls).toBe(1);
    expect(presented).toEqual(['Bearer valid', 'Bearer valid', 'Bearer valid']);
    // A later request asks again.
    const later = sync(new Uint8Array([0]));
    for (let i = 0; i < 4; i++) await Promise.resolve();
    answer({ authorization: 'Bearer valid' });
    await later;
    expect(calls).toBe(2);
  });

  test('a failing source fails the request with the retryable sync.auth_required', async () => {
    const { presented, doFetch } = authHost(() => 'valid');
    const transport = httpSyncTransport('https://host/sync', {
      fetch: doFetch,
      headers: async () => {
        throw new Error('token store locked: secret detail');
      },
    });
    const error: unknown = await transport(new Uint8Array([0])).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(ClientSyncError);
    expect(error).toMatchObject({
      code: 'sync.auth_required',
      message: 'the header source failed',
      retryable: true,
    });
    expect(error instanceof ClientSyncError && error.details).toEqual({
      causeKind: 'header_source',
    });
    expect(presented).toEqual([]);
  });

  test('a refusal after a 401 preserves the cause and prevents the retry', async () => {
    const { presented, doFetch } = authHost(() => 'valid');
    const credential = 'Bearer private credential';
    const transport = httpSyncTransport('https://host/sync', {
      fetch: doFetch,
      headers: (rejected) => {
        if (rejected === undefined) return { authorization: credential };
        expect(rejected.authorization).toBe(credential);
        throw new HeaderRefusal('auth.context_closed');
      },
    });
    const error: unknown = await transport(new Uint8Array([0])).catch(
      (error: unknown) => error,
    );
    expect(error).toMatchObject({
      code: 'sync.auth_required',
      message: 'the header source failed',
      retryable: true,
    });
    expect(error instanceof ClientSyncError && error.details).toEqual({
      causeKind: 'header_source',
      cause: 'auth.context_closed',
    });
    expect(presented).toEqual([credential]);
  });

  test('a refusal reaches every reader of its flight, with separate client and round causes', async () => {
    const { presented, doFetch } = authHost(() => 'valid');
    const release = Promise.withResolvers<void>();
    const contexts: unknown[] = [];
    const transport = httpSyncTransport('https://host/sync', {
      fetch: doFetch,
      headers: async (_rejected, context) => {
        contexts.push(context);
        await release.promise;
        throw new HeaderRefusal(
          context?.clientId === 'b'
            ? 'auth.service_unavailable'
            : context?.round === 1
              ? 'auth.os_locked'
              : 'auth.context_closed',
        );
      },
    });
    const reads = [
      { clientId: 'a', round: 1 },
      { clientId: 'a', round: 1 },
      { clientId: 'a', round: 2 },
      { clientId: 'b', round: 1 },
    ].map((context) =>
      transport(new Uint8Array([0]), undefined, context).catch(
        (error: unknown) => error,
      ),
    );
    release.resolve();
    const errors = await Promise.all(reads);
    expect(errors[0]).toBe(errors[1]);
    expect(
      errors.map((error) => error instanceof ClientSyncError && error.details),
    ).toEqual(
      [
        'auth.os_locked',
        'auth.os_locked',
        'auth.context_closed',
        'auth.service_unavailable',
      ].map((cause) => ({ causeKind: 'header_source', cause })),
    );
    expect(contexts).toHaveLength(3);
    expect(presented).toEqual([]);
  });

  test('a refusal accepts an optional cause and rejects an invalid code at construction', () => {
    expect(HeaderRefusal.causeOf(new HeaderRefusal())).toBeUndefined();
    const boundary = `a.${'b'.repeat(62)}`;
    expect(HeaderRefusal.causeOf(new HeaderRefusal(boundary))).toBe(boundary);
    for (const cause of [
      '',
      'one',
      'auth.Signed_out',
      'auth..closed',
      'auth.1closed',
      'auth.é',
      'auth.closed\n',
      'private source exception',
      `${boundary}b`,
    ]) {
      expect(() => new HeaderRefusal(cause)).toThrow(
        'invalid header refusal cause code',
      );
    }
  });

  test('the source gets the replica, round and target; flights are per replica and round', async () => {
    const { presented, doFetch } = authHost(() => 'valid');
    const contexts: unknown[] = [];
    const answers: ((headers: Record<string, string>) => void)[] = [];
    const headers: HeaderSource = (_rejected, context) => {
      contexts.push(context);
      return new Promise((resolve) => answers.push(resolve));
    };
    const sync = httpSyncTransport('https://host/sync', {
      fetch: doFetch,
      headers,
    });
    const segments = httpSegmentDownloader('https://host/segments', {
      fetch: doFetch,
      headers,
    });
    const blobs = httpBlobTransport('https://host/blobs', {
      fetch: doFetch,
      headers,
    });
    const round1 = { clientId: 'a', round: 1 };
    const pending = Promise.all([
      segments({
        segmentId: 'sha256:ab',
        table: 'tasks',
        requestedScopesJson: '{}',
        context: round1,
      }),
      sync(new Uint8Array([0]), undefined, round1),
      sync(new Uint8Array([0]), undefined, { clientId: 'a', round: 2 }),
      sync(new Uint8Array([0]), undefined, { clientId: 'b', round: 1 }),
      blobs.upload('sha256:ab', new Uint8Array([1]), undefined, undefined, {
        clientId: 'a',
        round: null,
      }),
    ]);
    for (let i = 0; i < 4; i++) await Promise.resolve();
    // One question per (replica, round): the segment and the sync of round 1
    // share the first.
    expect(contexts).toEqual([
      { clientId: 'a', round: 1, target: 'segment' },
      { clientId: 'a', round: 2, target: 'sync' },
      { clientId: 'b', round: 1, target: 'sync' },
      { clientId: 'a', round: null, target: 'blob' },
    ]);
    for (const answer of answers) answer({ authorization: 'Bearer valid' });
    await pending;
    expect(presented).toHaveLength(5);
  });

  test('signed segment URLs never ask the source and carry no headers', async () => {
    const { presented, doFetch } = authHost(() => 'valid');
    let calls = 0;
    const downloader = httpSegmentDownloader('https://host/segments', {
      fetch: doFetch,
      headers: () => {
        calls += 1;
        return { authorization: 'Bearer valid' };
      },
    });
    // The fake host refuses the headerless request; only the source count matters.
    await downloader.fetchUrl?.('https://cdn.example/x').catch(() => undefined);
    expect(calls).toBe(0);
    expect(presented).toEqual([undefined]);
  });
});
