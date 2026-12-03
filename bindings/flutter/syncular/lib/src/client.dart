// SyncularClient — an idiomatic Dart wrapper over the syncular-ffi C core, the
// Flutter/Dart sibling of bindings/swift and bindings/kotlin. Deliberately
// THIN: it owns the opaque handle, marshals JSON, exposes typed conveniences
// over the common commands, and runs the `poll_event` loop delivering events to
// a broadcast Stream. Sync/lifecycle logic the core doesn't own lives here (the
// wrapper owns lifecycle): pause()/resume()/close().
//
// The core is thread-affine (drive one handle from one thread). Dart's default
// concurrency model makes this natural: all command dispatch AND the poll loop
// run on the same isolate (the one that created the handle). The poll loop is a
// Timer.periodic doing NON-BLOCKING polls (timeout_ms = 0), so it never blocks
// the isolate and never races the command path — the honest simple choice over
// a background isolate, which the callback-free FFI does not need. See README's
// "Event delivery" note.
//
// The one exception is the header channel: a command blocks this isolate
// while the native transport waits for headers, so a client with a header
// source answers `poll_headers` from a small auth isolate of its own, which
// calls only the two lock-free header functions.
import 'dart:async';
import 'dart:ffi';
import 'dart:isolate';

import 'ffi.dart';

/// An event surfaced by the native core's `poll_event`: an exact revisioned
/// `change` batch, explicit `sync-intent`, ephemeral `presence`, a
/// `scopes-changed` notice (SPEC §8.7: run the app's unit discovery), or a
/// privacy-safe `diagnostics` snapshot. The full decoded object is preserved in
/// [payload]; [type] is lifted for switching.
class SyncularEvent {
  /// The event discriminator (`"change"`, `"sync-intent"`, …).
  final String type;

  /// The full decoded event object (includes any extra fields like `count`).
  final Map<String, Object?> payload;

  const SyncularEvent(this.type, this.payload);

  @override
  String toString() => 'SyncularEvent($type, $payload)';
}

/// The error a `{error}` reply surfaces (mirrors the Swift `SyncularError` and
/// the Kotlin `SyncularException`): a stable [code] plus a [message]. [details]
/// carries the structured error details of an `{error}` reply (for example
/// `{'reason': ...}` on `sync.attach_rejected`), or null when the core sent none.
class SyncularError implements Exception {
  final String code;
  final String message;
  final Object? details;
  const SyncularError(this.code, this.message, {this.details});

  @override
  String toString() => 'SyncularError($code): $message';
}

/// §4.8 completeness oracle (I3): the windowed-in [units] of a window base,
/// plus the [pending] subset whose bootstrap has not yet completed.
/// Registration alone is not completeness — a pending unit's local replica
/// may be empty or partial, so render it as loading/partial, never complete.
/// A unit with zero server rows still completes once its bootstrap finishes.
class WindowState {
  const WindowState({required this.units, required this.pending});

  /// Windowed-in units for the base, ordered by value.
  final List<String> units;

  /// Registered units whose bootstrap has not yet completed.
  final List<String> pending;

  /// The per-unit verdict: registered AND bootstrap-complete.
  bool complete(String unit) => units.contains(unit) && !pending.contains(unit);
}

/// Configuration for a [SyncularClient]. [baseUrl] engages the native HTTP+WS
/// transport (only in a `native-transport` core build); omit it for the
/// dependency-lean, offline-first local core. [dbPath] installs a file-backed
/// SQLite database so state persists across launches; omit for in-memory.
/// The request a header source answers for: the client, the sync round's
/// sequence number (the `attempt` progress reports; null outside a round),
/// and what the request reaches: `'sync'`, `'segment'`, `'blob'` or
/// `'realtime'`. A plain final class, so the auth isolate receives it.
final class SyncularHeaderContext {
  final String clientId;
  final int? round;
  final String target;
  const SyncularHeaderContext(
      {required this.clientId, required this.round, required this.target});
}

/// Throw from a header source to refuse with an optional fixed cause code.
final class SyncularHeaderRefusal implements Exception {
  final String? cause;

  SyncularHeaderRefusal([this.cause]) {
    final code = cause;
    if (code != null &&
        (code.length > 64 ||
            !RegExp(r'^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$').hasMatch(code))) {
      throw const SyncularError(
          'sync.invalid_request', 'invalid header refusal cause code');
    }
  }
}

class SyncularConfig {
  /// Base URL of the sync server mount, e.g. `https://host/sync`. Requires a
  /// core built with `native-transport`; ignored by the lean core (network
  /// commands then fail with `transport.unavailable`).
  final String? baseUrl;

  /// SPEC §12 local authority: path of the authority's own SQLite file, never
  /// [dbPath]. Rounds go to the in-process authority until
  /// [SyncularClient.attachLocalAuthority] completes, then to [baseUrl]. The
  /// attach needs [baseUrl]. Null runs without a local authority.
  final String? localAuthorityPath;

  /// Optional explicit realtime socket URL. Derived from [baseUrl] if null.
  final String? wsUrl;

  /// The header source of the native transport (auth, tenant, …); required
  /// with [baseUrl]. The core asks before a host-authenticated request and
  /// once more after the server refuses them (401 or a realtime auth close),
  /// passing the refused headers as `rejected` and the request's
  /// [SyncularHeaderContext] as `context`; otherwise `rejected` is
  /// null. A throw, or no answer within 30 s, fails that request with
  /// retryable `sync.auth_required`. Throw [SyncularHeaderRefusal] to include
  /// a cause code.
  ///
  /// It runs in the client's auth isolate while the command that needs the
  /// headers blocks the owning isolate, so it must be a top-level or static
  /// function, and its token state (secure storage, its own refresh) lives in
  /// that isolate, never in the owning isolate's memory.
  final Future<Map<String, String>> Function(
      Map<String, String>? rejected, SyncularHeaderContext context)? headers;

  /// Path to the on-disk SQLite database. Null → in-memory (no persistence).
  final String? dbPath;

  /// Silence bound for one HTTP request, in milliseconds: the longest any
  /// connect, request or response step, or any wait between body bytes, may
  /// take. Null leaves the request unbounded.
  final int? requestTimeoutMs;

  /// One monotonic deadline for the total time of a sync round, in
  /// milliseconds. It also fails a slow transfer that is still making
  /// progress. Null leaves the round unbounded.
  final int? roundDeadlineMs;

  /// Largest HTTP request body the transport sends, in bytes. Null is unbounded.
  final int? maxRequestBytes;

  /// Largest decoded HTTP response body the transport accepts, in bytes. Null is
  /// unbounded.
  final int? maxResponseBytes;

  /// Redirect handling: `"deny"` (the default) refuses every redirect;
  /// `"follow"` follows only an uncredentialed request.
  final String? redirects;

  /// Interval the server sends realtime heartbeats at, in milliseconds
  /// (default 30000). The transport treats twice this interval of silence as a
  /// lost socket.
  final int? realtimeHeartbeatMs;

  const SyncularConfig({
    this.baseUrl,
    this.localAuthorityPath,
    this.wsUrl,
    this.headers,
    this.dbPath,
    this.requestTimeoutMs,
    this.roundDeadlineMs,
    this.maxRequestBytes,
    this.maxResponseBytes,
    this.redirects,
    this.realtimeHeartbeatMs,
  });

  /// The `syncular_client_new` config JSON (transport fields only; `dbPath`
  /// rides on `create`).
  Map<String, Object?> _newConfigJson() {
    final object = <String, Object?>{};
    if (baseUrl != null) object['baseUrl'] = baseUrl;
    if (localAuthorityPath != null) {
      object['localAuthorityPath'] = localAuthorityPath;
    }
    if (wsUrl != null) object['wsUrl'] = wsUrl;
    if (requestTimeoutMs != null) object['requestTimeoutMs'] = requestTimeoutMs;
    if (roundDeadlineMs != null) object['roundDeadlineMs'] = roundDeadlineMs;
    if (maxRequestBytes != null) object['maxRequestBytes'] = maxRequestBytes;
    if (maxResponseBytes != null) object['maxResponseBytes'] = maxResponseBytes;
    if (redirects != null) object['redirects'] = redirects;
    if (realtimeHeartbeatMs != null) {
      object['realtimeHeartbeatMs'] = realtimeHeartbeatMs;
    }
    return object;
  }
}

/// The idiomatic wrapper. Construct with [SyncularClient.create] (a schema +
/// optional clientId, which issue the native `create`), then use the typed conveniences
/// or the raw [command]. Listen to [events] for client-observable events.
class SyncularClient {
  final SyncularFfi _ffi;
  Pointer<Void> _handle;
  final Duration _pollInterval;

  Timer? _pollTimer;
  bool _closed = false;

  /// The auth isolate answering `poll_headers` (null once its spawn failed),
  /// and the port its exit arrives on; both null without a header source.
  Future<Isolate?>? _auth;
  ReceivePort? _authExit;

  final StreamController<SyncularEvent> _eventController =
      StreamController<SyncularEvent>.broadcast();

  SyncularClient._(this._ffi, this._handle, this._pollInterval);

  /// A broadcast stream of client-observable events (delivered on the owning
  /// isolate's event loop, so listeners can touch UI state directly).
  Stream<SyncularEvent> get events => _eventController.stream;

  /// Create the native core and issue `create` with the given schema,
  /// then start the event poll loop and, with [SyncularConfig.headers], the
  /// auth isolate.
  ///
  /// - [clientId]: optional explicit stable id. When omitted, the core creates
  ///   and persists one in the database.
  /// - [schema]: the generated schema JSON (from typegen) as a Dart Map.
  /// - [config]: transport + db-path configuration.
  /// - [limits]: optional §4.2 client limits, forwarded to `create`.
  /// - [libraryPath]: explicit dylib path override (tests point it at the built
  ///   core); null uses the per-platform default / `SYNCULAR_LIBRARY_PATH`.
  /// - [pollInterval]: how often the non-blocking poll runs (default 40 ms).
  static SyncularClient create({
    String? clientId,
    required Map<String, Object?> schema,
    SyncularConfig config = const SyncularConfig(),
    Map<String, Object?>? limits,
    String? libraryPath,
    Duration pollInterval = const Duration(milliseconds: 40),
  }) {
    if (config.baseUrl != null && config.headers == null) {
      throw const SyncularError('client.headers_required',
          'a client with baseUrl needs a headers source');
    }
    final ffi = SyncularFfi(libraryPath: libraryPath);
    final handle = ffi.clientNew(encodeJson(config._newConfigJson()));
    if (handle == nullptr) {
      throw const SyncularError(
        'client.failed',
        'syncular_client_new returned null (malformed config or unsupported transport)',
      );
    }
    final client = SyncularClient._(ffi, handle, pollInterval);
    final createParams = <String, Object?>{'schema': schema};
    if (clientId != null) createParams['clientId'] = clientId;
    if (config.dbPath != null) createParams['dbPath'] = config.dbPath;
    if (limits != null) createParams['limits'] = limits;
    client.command('create', createParams);
    client._startPollLoop();
    final headers = config.headers;
    if (headers != null) {
      final exit = ReceivePort();
      client._authExit = exit;
      // A source that cannot be sent to the auth isolate fails the spawn; the
      // error goes to [events] and [close] still frees the core.
      client._auth = Future.sync(() => Isolate.spawn(
              _answerHeaderRequests, (handle.address, libraryPath, headers),
              onExit: exit.sendPort, debugName: 'syncular-auth'))
          .then<Isolate?>((isolate) => isolate, onError: (Object error) {
        if (!client._eventController.isClosed) {
          client._eventController.addError(error);
        }
        return null;
      });
    }
    return client;
  }

  /// The auth isolate: polls the header channel, runs the source for each
  /// request and provides its answer, until [close] kills it. Both header
  /// functions skip the core lock, so they proceed while a command holds it.
  static Future<void> _answerHeaderRequests(
      (
        int,
        String?,
        Future<Map<String, String>> Function(
            Map<String, String>?, SyncularHeaderContext)
      ) setup) async {
    final (address, libraryPath, source) = setup;
    final ffi = SyncularFfi(libraryPath: libraryPath);
    final handle = Pointer<Void>.fromAddress(address);
    while (true) {
      final request = ffi.clientPollHeaders(handle, 25);
      if (request == null) {
        // One event-loop turn between polls, so [close]'s kill lands here
        // and never inside a header function.
        await Future<void>.delayed(Duration.zero);
        continue;
      }
      final (requestId, headersJson) = await answerHeaders(request, source);
      ffi.clientProvideHeaders(handle, requestId, headersJson);
    }
  }

  /// Package-internal: run [source] for one
  /// `{"requestId":n,"rejected":...,"clientId":...,"round":...,"target":...}`
  /// header request. Completes with the request id and the header answer JSON.
  /// A request missing `clientId` or `target` receives a causeless refusal.
  static Future<(int, String)> answerHeaders(String request,
      Future<Map<String, String>> Function(
            Map<String, String>?, SyncularHeaderContext) source) async {
    final decoded = decodeJson(request);
    if (decoded is! Map || decoded['requestId'] is! int) {
      throw const SyncularError(
          'client.invalid_host_response', 'invalid header request');
    }
    final requestId = decoded['requestId'] as int;
    final clientId = decoded['clientId'];
    final target = decoded['target'];
    final round = decoded['round'];
    if (clientId is! String || target is! String || (round != null && round is! int)) {
      return (requestId, 'null');
    }
    final rejected = decoded['rejected'];
    try {
      final headers = await source(
          rejected is Map
              ? rejected.map((name, value) => MapEntry('$name', '$value'))
              : null,
          SyncularHeaderContext(
              clientId: clientId, round: round as int?, target: target));
      return (requestId, encodeJson(headers));
    } on SyncularHeaderRefusal catch (refusal) {
      final cause = refusal.cause;
      return (
        requestId,
        cause == null ? 'null' : encodeJson({'refused': {'cause': cause}})
      );
    } on Object {
      return (requestId, 'null');
    }
  }

  // -- Raw command ------------------------------------------------------------

  /// Run one raw JSON command through the core. Returns the `result` value (a
  /// `Map<String, Object?>`), or throws [SyncularError] on an `{error}` reply.
  Map<String, Object?> command(String method, Map<String, Object?> params) {
    if (_closed) {
      throw const SyncularError('client.closed', 'client is closed');
    }
    final request = {'method': method, 'params': params};
    final replyJson = _ffi.clientCommand(_handle, encodeJson(request));
    if (replyJson == null) {
      throw const SyncularError('client.failed', 'null reply (null handle)');
    }
    final reply = decodeJson(replyJson);
    if (reply is! Map) {
      throw const SyncularError('client.failed', 'non-object reply');
    }
    final error = reply['error'];
    if (error is Map) {
      throw SyncularError(
        (error['code'] as String?) ?? 'client.failed',
        (error['message'] as String?) ?? 'command failed',
        details: error['details'],
      );
    }
    final result = reply['result'];
    if (result is Map) return result.cast<String, Object?>();
    return reply.cast<String, Object?>();
  }

  // -- Typed conveniences (mirror the command surface) ------------------------

  /// Apply local mutations optimistically; returns the client commit id. Works
  /// OFFLINE — the row is visible immediately via [readRows]/[query].
  String mutate(List<Map<String, Object?>> mutations) {
    final result = command('mutate', {'mutations': mutations});
    final id = result['clientCommitId'];
    if (id is! String) {
      throw const SyncularError(
          'client.failed', 'mutate returned no clientCommitId');
    }
    return id;
  }

  // -- Native CRDT (SPEC.md §5.10.5; needs the FFI `crdt-yjs` feature) ---------

  /// Materialize a `crdt` column's collaborative text — decoded from the stored
  /// (server-merged) Yjs bytes. [name] selects the shared text (default
  /// `'text'`). An absent row / NULL column is the empty document.
  String crdtText(String table, String rowId, String column,
      {String name = 'text'}) {
    final result = command('crdtText', {
      'table': table,
      'rowId': rowId,
      'column': column,
      'name': name,
    });
    final text = result['text'];
    if (text is! String) {
      throw const SyncularError('client.failed', 'crdtText returned no text');
    }
    return text;
  }

  /// Insert [value] at UTF-16 offset [index] in a `crdt` column's text and push
  /// the resulting Yjs update (baseVersion-less). Returns the commit id.
  String crdtInsertText(
    String table,
    String rowId,
    String column,
    int index,
    String value, {
    String name = 'text',
  }) =>
      _crdtCommitId('crdtInsertText', {
        'table': table,
        'rowId': rowId,
        'column': column,
        'name': name,
        'index': index,
        'value': value,
      });

  /// Delete [len] UTF-16 code units at [index] in a `crdt` column's text.
  String crdtDeleteText(
    String table,
    String rowId,
    String column,
    int index,
    int len, {
    String name = 'text',
  }) =>
      _crdtCommitId('crdtDeleteText', {
        'table': table,
        'rowId': rowId,
        'column': column,
        'name': name,
        'index': index,
        'len': len,
      });

  /// Escape hatch: apply an arbitrary Yjs [update] onto a `crdt` column.
  String crdtApplyUpdate(
          String table, String rowId, String column, List<int> update) =>
      _crdtCommitId('crdtApplyUpdate', {
        'table': table,
        'rowId': rowId,
        'column': column,
        'update': _bytes(update),
      });

  /// The `{"$bytes":"<hex>"}` driver form of raw bytes.
  static Map<String, String> _bytes(List<int> value) => {
        r'$bytes': value
            .map((b) => (b & 0xff).toRadixString(16).padLeft(2, '0'))
            .join(),
      };

  String _crdtCommitId(String method, Map<String, Object?> params) {
    final result = command(method, params);
    final id = result['clientCommitId'];
    if (id is! String) {
      throw SyncularError(
          'client.failed', '$method returned no clientCommitId');
    }
    return id;
  }

  /// Register one unit (SPEC §4.1): one value per scope variable. Returns
  /// the unit id derived from the scope map. Local; sync fills it.
  String subscribe(Map<String, String> scopes) {
    final id = command('subscribe', {'scopes': scopes})['id'];
    if (id is! String) {
      throw const SyncularError(
          'client.invalid_host_response', 'subscribe returned no id');
    }
    return id;
  }

  /// Register several units in one local transaction; returns their ids.
  List<String> subscribeMany(List<Map<String, String>> units) =>
      _strings(command('subscribeMany', {'units': units})['ids'],
          'subscribeMany ids');

  /// Release the explicit reference to a unit; its rows stay.
  void unsubscribe(String id) => command('unsubscribe', {'id': id});

  /// Every registered unit record in registration order (SPEC §4.1).
  List<Map<String, Object?>> units() {
    final units = command('units', const {})['units'];
    if (units is! List ||
        units.any((entry) => entry is! Map<String, Object?>)) {
      throw const SyncularError(
          'client.invalid_host_response', 'invalid units');
    }
    return units.cast<Map<String, Object?>>();
  }

  /// One unit record, or null when the id is not registered.
  Map<String, Object?>? unit(String id) {
    final result = command('unit', {'id': id});
    final unit = result['unit'];
    if (!result.containsKey('unit') ||
        (unit != null && unit is! Map<String, Object?>)) {
      throw const SyncularError(
          'client.invalid_host_response', 'invalid unit');
    }
    return unit as Map<String, Object?>?;
  }

  /// One unit's persisted catch-up state (SPEC §7.5): `known` or `unknown`.
  Map<String, Object?> unitCatchup(String id) {
    final units = command('snapshotRead', {
      'statements': const [],
      'units': [id],
    })['units'];
    if (units is! List ||
        units.length != 1 ||
        units[0] is! Map<String, Object?>) {
      throw const SyncularError(
          'client.invalid_host_response', 'unit catch-up missing');
    }
    return units[0] as Map<String, Object?>;
  }

  /// Add [keys] (raw key bytes by key id) to the active encryption keyring.
  /// Rows encrypted under an added key decrypt from then on; the keys already
  /// in the keyring stay.
  void addEncryptionKeys(Map<String, List<int>> keys) =>
      command('addEncryptionKeys', {
        'keys': keys.map((keyId, bytes) => MapEntry(keyId, _bytes(bytes))),
      });

  /// SPEC §12.3 local-authority state: `local`, `attaching` or `attached`, or
  /// null when the client has no [SyncularConfig.localAuthorityPath].
  String? localAuthorityState() =>
      command('localAuthorityState', const {})['state'] as String?;

  /// SPEC §12.3: upload the local authority's rows to [SyncularConfig.baseUrl]
  /// with the headers from [SyncularConfig.headers], then sync with that
  /// server.
  /// Throws [SyncularError] `sync.attach_rejected` (`details['reason']`) when
  /// the server refuses an upload commit, and
  /// `client.local_authority_unconfigured` without a `localAuthorityPath` or
  /// `baseUrl`.
  void attachLocalAuthority() => command('attachLocalAuthority', const {});

  /// SPEC §12.3: delete the rows a stopped attach uploaded, then sync locally.
  void abandonLocalAuthorityAttach() =>
      command('abandonLocalAuthorityAttach', const {});

  /// Run one sync round against the server (needs `native-transport`). Never
  /// errors out-of-band; inspect `ok`/`errorCode` on the returned map.
  Map<String, Object?> sync() => command('sync', const {});

  /// Drive sync to quiescence (needs `native-transport`).
  Map<String, Object?> syncUntilIdle({int? maxRounds, int? timeoutMs}) {
    final p = <String, Object?>{};
    if (maxRounds != null) p['maxRounds'] = maxRounds;
    if (timeoutMs != null) p['timeoutMs'] = timeoutMs;
    return command('syncUntilIdle', p);
  }

  /// Prove every retained base after a completed post-rejection pull.
  Map<String, Object?> proveCurrentBase(Map<String, Object?> outcome,
      {int? maxRounds}) {
    final p = <String, Object?>{'outcome': outcome};
    if (maxRounds != null) p['maxRounds'] = maxRounds;
    return command('proveCurrentBase', p);
  }

  /// Record a held replacement for an active conflict or rejection
  /// (SPEC.md §7.2.2) and return its client commit id. Without [replacement]
  /// the outcome's own operations are kept; a later idle drive writes or
  /// refuses the decision.
  String replaceCommitOutcome(Map<String, Object?> outcome,
      {List<Map<String, Object?>>? replacement}) {
    final result = command('replaceCommitOutcome', {
      'clientCommitId': outcome['clientCommitId'],
      'sequence': outcome['sequence'],
      if (replacement != null) 'replacement': replacement,
    });
    final id = result['clientCommitId'];
    if (id is! String) {
      throw const SyncularError(
          'client.failed', 'replaceCommitOutcome returned no clientCommitId');
    }
    return id;
  }

  /// Read all locally-visible rows of a table as RowState maps
  /// (`{rowId, version, values}`; `version == -1` = optimistic/offline).
  List<Map<String, Object?>> readRows(String table) {
    final result = command('readRows', {'table': table});
    final rows = result['rows'];
    if (rows is List) {
      return rows.map((r) => (r as Map).cast<String, Object?>()).toList();
    }
    return const [];
  }

  /// Run arbitrary read-only SQL over the local visible tables (the live-query
  /// fast path). Params ride as driver value forms; bytes as `{"$bytes":hex}`.
  /// Returns flat SQL rows.
  List<Map<String, Object?>> query(String sql,
      {List<Object?> params = const []}) {
    final result = command('query', {'sql': sql, 'params': params});
    final rows = result['rows'];
    if (rows is List) {
      return rows.map((r) => (r as Map).cast<String, Object?>()).toList();
    }
    return const [];
  }

  /// Pending client commit ids (the offline outbox — non-empty after a local
  /// [mutate] until sync drains it). The honest "unsynced work" signal.
  List<String> pendingCommitIds() {
    return _strings(
        command('pendingCommitIds', const {})['ids'], 'commit ids');
  }

  /// Atomically read rows, coverage, and the local revision.
  Map<String, Object?> querySnapshot(String sql,
          {List<Object?> params = const [],
          List<Map<String, Object?>> coverage = const []}) =>
      command('querySnapshot',
          {'sql': sql, 'params': params, 'coverage': coverage});

  /// One read for outbox count, upgrade state, lease, schema floor, and sync-needed state.
  Map<String, Object?> statusSnapshot() => command('statusSnapshot', const {});

  /// The version 2 privacy-safe diagnostics snapshot (SPEC §7.6).
  Map<String, Object?> diagnosticsSnapshot() =>
      command('diagnosticsSnapshot', const {});

  /// One commit's delivery status (SPEC §7.5): `pending`, `known` with its
  /// outcome, or `unknown`.
  Map<String, Object?> commitDelivery(String clientCommitId) =>
      command('commitDelivery', {'clientCommitId': clientCommitId});

  List<Map<String, Object?>> commitOutcomes(
      [Map<String, Object?> query = const {}]) {
    final outcomes = command('commitOutcomes', {'query': query})['outcomes'];
    if (outcomes is! List ||
        outcomes.any((entry) => entry is! Map<String, Object?>)) {
      throw const SyncularError(
          'client.invalid_host_response', 'invalid commit outcomes');
    }
    return outcomes.cast<Map<String, Object?>>();
  }

  Map<String, Object?> resolveCommitOutcome(Map<String, Object?> input) {
    final outcome =
        command('resolveCommitOutcome', {'input': input})['outcome'];
    if (outcome is! Map<String, Object?>) {
      throw const SyncularError(
          'client.invalid_host_response', 'resolved commit outcome missing');
    }
    return outcome;
  }

  List<Map<String, Object?>> rejections() {
    final rejections = command('rejections', const {})['rejections'];
    if (rejections is! List ||
        rejections.any((entry) => entry is! Map<String, Object?>)) {
      throw const SyncularError(
          'client.invalid_host_response', 'invalid rejections');
    }
    return rejections.cast<Map<String, Object?>>();
  }

  /// Current conflicts (§6).
  List<Map<String, Object?>> conflicts() {
    final result = command('conflicts', const {});
    final list = result['conflicts'];
    if (list is List) {
      return list.map((c) => (c as Map).cast<String, Object?>()).toList();
    }
    return const [];
  }

  /// Presence peers for a scope key (§8.6).
  List<Map<String, Object?>> presence(String scopeKey) {
    final result = command('presence', {'scopeKey': scopeKey});
    final peers = result['peers'];
    if (peers is List) {
      return peers.map((p) => (p as Map).cast<String, Object?>()).toList();
    }
    return const [];
  }

  /// Publish (or clear, with null) a presence doc for a scope key.
  void setPresence(String scopeKey, Object? doc) =>
      command('setPresence', {'scopeKey': scopeKey, 'doc': doc});

  /// §4.8 windowed sync: set the windowed-in values of a window base, one
  /// unit per value of [variable], each sharing [fixedScopes]. Widening
  /// bootstraps the new units; narrowing evicts the removed ones.
  void setWindow(String variable, List<String> units,
          {Map<String, String> fixedScopes = const {}}) =>
      command('setWindow', {
        'base': {'variable': variable, 'fixedScopes': fixedScopes},
        'units': units,
      });

  /// §4.8 windowed sync: the completeness oracle for a window base — the
  /// windowed-in units plus the subset whose bootstrap has not yet
  /// completed. Registration alone is not completeness: render a
  /// [WindowState.pending] unit as loading/partial, never as complete.
  WindowState windowState(String variable,
      {Map<String, String> fixedScopes = const {}}) {
    final result = command('windowState', {
      'base': {'variable': variable, 'fixedScopes': fixedScopes},
    });
    return WindowState(
      units: _strings(result['units'], 'window units'),
      pending: _strings(result['pending'], 'window pending'),
    );
  }

  /// A host string list; anything else is `client.invalid_host_response`.
  static List<String> _strings(Object? value, String field) {
    if (value is! List || value.any((entry) => entry is! String)) {
      throw SyncularError('client.invalid_host_response', '$field invalid');
    }
    return value.cast<String>();
  }

  /// Open the realtime socket (needs `native-transport`).
  void connectRealtime() => command('connectRealtime', const {});

  /// Close the realtime socket.
  void disconnectRealtime() => command('disconnectRealtime', const {});

  // -- Lifecycle (owned by the wrapper) ---------------------------------------

  /// Pause background activity — stop the event poll loop and disconnect the
  /// realtime socket. Call from `AppLifecycleState.paused` / a connectivity-lost
  /// handler. The database and offline outbox are intact; mutations still queue.
  /// [resume] restarts the loop and socket. Honest scope: the core has no single
  /// "stop everything" command, so pause = stop-poll + disconnect.
  void pause() {
    _stopPollLoop();
    try {
      disconnectRealtime(); // lean/offline core has no socket
    } on SyncularError {
      // best-effort
    }
  }

  /// Resume after [pause] — reconnect realtime (if present) and restart the poll.
  void resume() {
    try {
      connectRealtime();
    } on SyncularError {
      // best-effort
    }
    _startPollLoop();
  }

  /// Close the core, releasing its database/transport/socket. Idempotent;
  /// commands throw `client.closed` after. Stops the poll loop first, so the
  /// handle is never freed under an in-flight poll (the poll runs on THIS
  /// isolate, so stopping the Timer synchronously guarantees no overlap).
  ///
  /// With a header source, close kills the auth isolate and frees the core
  /// once that isolate has exited, a few event-loop turns after close
  /// returns: the kill lands between header calls, so no thread is inside the
  /// core when it is freed. When the auth isolate never started, the core is
  /// freed as soon as that spawn failure is known.
  void close() {
    _stopPollLoop();
    if (_closed) return;
    _closed = true;
    final handle = _handle;
    _handle = nullptr;
    _eventController.close();
    final auth = _auth;
    final authExit = _authExit;
    if (auth == null || authExit == null) {
      _ffi.clientClose(handle);
      return;
    }
    authExit.first.then((_) => _ffi.clientClose(handle));
    auth.then((isolate) => isolate == null
        ? authExit.sendPort.send(null)
        : isolate.kill(priority: Isolate.beforeNextEvent));
  }

  // -- Event poll loop --------------------------------------------------------

  void _startPollLoop() {
    if (_closed || _pollTimer != null) return;
    _pollTimer = Timer.periodic(_pollInterval, (_) => _drainEvents());
  }

  void _stopPollLoop() {
    _pollTimer?.cancel();
    _pollTimer = null;
  }

  /// Drain all events currently queued in the core with NON-BLOCKING polls
  /// (timeout_ms = 0), delivering each to [events]. Non-blocking means the
  /// isolate is never parked inside the FFI — the poll returns immediately when
  /// the queue is empty. Runs on the owning isolate, so it can never race an
  /// in-flight command.
  void _drainEvents() {
    if (_closed) return;
    while (true) {
      final eventJson = _ffi.clientPollEvent(_handle, 0);
      if (eventJson == null) return;
      handleEvent(eventJson);
    }
  }

  /// Answer a `realtime-wake` with `drainRealtime` through [command]; deliver
  /// any other event to [events]. Package-internal: the poll loop calls it.
  void handleEvent(String eventJson) {
    final value = decodeJson(eventJson);
    if (value is! Map) return;
    final type = value['type'];
    if (type is! String) return;
    if (type == 'realtime-wake') {
      command('drainRealtime', {});
    } else {
      _eventController.add(SyncularEvent(type, value.cast<String, Object?>()));
    }
  }
}
