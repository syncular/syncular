/// syncular — an idiomatic Dart/Flutter wrapper over the syncular-ffi C-ABI
/// native core (the seven functions in `rust/ffi.h`), via `dart:ffi`.
///
/// It is the Flutter sibling of `bindings/swift` (`SyncularClient`) and
/// `bindings/kotlin` (`SyncularClient` via FFM): one JSON command surface
/// (`{method, params}` in, `{result|error}` out, bytes as `{"$bytes":hex}`),
/// typed conveniences, a `poll_event`-driven event Stream, and a
/// pause/resume/close lifecycle owned in the wrapper.
///
/// ```dart
/// final client = SyncularClient.create(
///   schema: todoSchema,
///   config: SyncularConfig(dbPath: '/path/to/todos.db'),
/// );
/// client.subscribe({'list_id': 'inbox'}); // returns the unit id
/// client.mutate([{'op': 'upsert', 'table': 'todos', 'values': {...}}]);
/// final rows = client.query('SELECT * FROM todos WHERE done = 0');
/// client.events.listen((e) { if (e.type == 'sync-intent') client.sync(); });
/// ```
library syncular;

export 'src/client.dart'
    show
        SyncularClient,
        SyncularConfig,
        SyncularEvent,
        SyncularError,
        SyncularHeaderContext,
        SyncularHeaderRefusal;
export 'src/connectivity.dart'
    show FlutterConnectivitySignal, SyncularConnectivityAdapter;
export 'src/ffi.dart' show SyncularFfi;
