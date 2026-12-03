// SyncularClient — an idiomatic Swift wrapper over the syncular-ffi C core.
//
// The native core (rust/crates/ffi) is callback-free and speaks one JSON
// command surface: `command_json` in, `{result|error}` JSON out, bytes as
// `{"$bytes":"<hex>"}`. This wrapper is deliberately THIN — it owns the opaque
// handle, marshals JSON, exposes typed conveniences over the common commands,
// and runs the `poll_event` loop on a background queue, delivering events on
// the main queue. Sync/lifecycle logic that isn't in the core lives here (the
// wrapper owns lifecycle): `pause()`/`resume()`.
//
// Thread-affinity: the core is thread-affine (drive one handle from one
// thread). This wrapper serializes ALL command dispatch through a private
// serial queue, and the poll loop runs on its own queue but only ever calls
// `poll_event` (which is safe to call while commands run — it drains a
// separate blocking queue inside the core). Never call the FFI directly.

import Foundation
import CSyncularFFI

/// An event surfaced by the native core's `poll_event`: exact revisioned
/// `change` batches, explicit `sync-intent`, ephemeral `presence`, a
/// `scopes-changed` notice (SPEC §8.7: run the app's unit discovery), or a
/// privacy-safe `diagnostics` snapshot. The raw JSON is preserved for
/// forward-compatibility; `type` is lifted for switching.
public struct SyncularEvent: Sendable {
    /// The event discriminator (`"change"`, `"sync-intent"`, …).
    public let type: String
    /// The full decoded event object (includes any extra fields like `count`).
    public let payload: [String: JSONValue]

    public init(type: String, payload: [String: JSONValue]) {
        self.type = type
        self.payload = payload
    }
}

/// The error a `{error}` reply surfaces (mirrors the web-client `ClientSyncError`
/// and the Tauri bridge's `TauriSyncError`): a stable `code`, a message, and
/// the structured `details` the core attaches (nil when it sends none).
public struct SyncularError: Error, Sendable, CustomStringConvertible {
    public let code: String
    public let message: String
    public let details: JSONValue?
    public init(code: String, message: String, details: JSONValue? = nil) {
        self.code = code
        self.message = message
        self.details = details
    }
    public var description: String { "SyncularError(\(code)): \(message)" }
}

/// The request a header source answers for: the client, the sync round's
/// sequence number (the `attempt` progress reports; nil outside a round), and
/// what the request reaches: `"sync"`, `"segment"`, `"blob"` or `"realtime"`.
public struct SyncularHeaderContext: Sendable, Equatable {
    public let clientId: String
    public let round: Int?
    public let target: String

    public init(clientId: String, round: Int?, target: String) {
        self.clientId = clientId
        self.round = round
        self.target = target
    }
}

/// Throw from a header source to refuse with an optional fixed cause code.
public struct SyncularHeaderRefusal: Error, Sendable {
    public let cause: String?

    public init(cause: String? = nil) throws {
        if let cause,
           cause.utf8.count > 64 ||
           cause.range(of: #"\A[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+\z"#, options: .regularExpression) == nil {
            throw SyncularError(code: "sync.invalid_request", message: "invalid header refusal cause code")
        }
        self.cause = cause
    }
}

/// Configuration for a `SyncularClient`. `baseUrl` engages the native HTTP+WS
/// transport (only in a `native-transport` build of the core); omit it for the
/// dependency-lean, offline-first local core. `dbPath` installs a file-backed
/// SQLite database so state persists across launches; omit for in-memory.
public struct SyncularConfig: Sendable {
    /// Base URL of the sync server mount, e.g. `https://host/sync`. Requires a
    /// core built with the `native-transport` feature; ignored by the lean core
    /// (network commands then fail with `transport.unavailable`).
    public var baseUrl: String?
    /// Optional explicit realtime socket URL. Derived from `baseUrl` if nil.
    public var wsUrl: String?
    /// Produces the request headers (auth, tenant, …) for the native
    /// transport. The core asks before a host-authenticated request and once
    /// more after the server refuses them (401 or a realtime auth close),
    /// passing the refused headers; otherwise `rejected` is nil. `context`
    /// names the client, round and target of the request. A thrown error
    /// fails that request with retryable `sync.auth_required`, as does an
    /// answer later than 30 s. Throw `SyncularHeaderRefusal` to include a
    /// cause code. Required with `baseUrl`. The client polls the
    /// core's header channel on its own queue and runs the source in a `Task`
    /// while the command that needs the headers blocks, so the source must not
    /// wait for the thread that issued that command (a blocked main actor, for
    /// example).
    public var headers: (@Sendable (_ rejected: [String: String]?, _ context: SyncularHeaderContext) async throws -> [String: String])?
    /// Path to the on-disk SQLite database. Nil → in-memory (no persistence).
    public var dbPath: String?
    /// Silence bound for one HTTP request, in milliseconds: the longest any
    /// connect, request or response step, or any wait between body bytes, may
    /// take. Nil leaves the request unbounded.
    public var requestTimeoutMs: UInt64?
    /// One monotonic deadline for the total time of a sync round, in
    /// milliseconds. It also fails a slow transfer that is still making
    /// progress. Nil leaves the round unbounded.
    public var roundDeadlineMs: UInt64?
    /// Largest HTTP request body the transport sends, in bytes. Nil is unbounded.
    public var maxRequestBytes: UInt64?
    /// Largest decoded HTTP response body the transport accepts, in bytes. Nil is
    /// unbounded.
    public var maxResponseBytes: UInt64?
    /// Redirect handling: `"deny"` (the default) refuses every redirect;
    /// `"follow"` follows only an uncredentialed request.
    public var redirects: String?
    /// Path to the local authority's own SQLite file (SPEC §12), never the
    /// replica's `dbPath`. Rounds run against the in-process authority until
    /// `attachLocalAuthority()` completes, then against `baseUrl`. Nil leaves the
    /// client server-attached from the start.
    public var localAuthorityPath: String?
    /// Interval the server sends realtime heartbeats at, in milliseconds
    /// (default 30000). The transport treats twice this interval of silence as
    /// a lost socket.
    public var realtimeHeartbeatMs: UInt64?

    public init(
        baseUrl: String? = nil,
        wsUrl: String? = nil,
        headers: (@Sendable (_ rejected: [String: String]?, _ context: SyncularHeaderContext) async throws -> [String: String])? = nil,
        dbPath: String? = nil,
        requestTimeoutMs: UInt64? = nil,
        roundDeadlineMs: UInt64? = nil,
        maxRequestBytes: UInt64? = nil,
        maxResponseBytes: UInt64? = nil,
        redirects: String? = nil,
        localAuthorityPath: String? = nil,
        realtimeHeartbeatMs: UInt64? = nil
    ) {
        self.baseUrl = baseUrl
        self.wsUrl = wsUrl
        self.headers = headers
        self.dbPath = dbPath
        self.requestTimeoutMs = requestTimeoutMs
        self.roundDeadlineMs = roundDeadlineMs
        self.maxRequestBytes = maxRequestBytes
        self.maxResponseBytes = maxResponseBytes
        self.redirects = redirects
        self.localAuthorityPath = localAuthorityPath
        self.realtimeHeartbeatMs = realtimeHeartbeatMs
    }

    /// The `syncular_client_new` config JSON. `dbPath` rides on `create`, not
    /// here, so only transport fields belong in the constructor config. Each
    /// numeric bound is a `u64` in the core, so it is serialized as an exact
    /// integer instead of a `Double`.
    func newConfigJSON() -> JSONValue {
        var object: [String: JSONValue] = [:]
        if let baseUrl { object["baseUrl"] = .string(baseUrl) }
        if let wsUrl { object["wsUrl"] = .string(wsUrl) }
        if let requestTimeoutMs { object["requestTimeoutMs"] = .unsigned(requestTimeoutMs) }
        if let roundDeadlineMs { object["roundDeadlineMs"] = .unsigned(roundDeadlineMs) }
        if let maxRequestBytes { object["maxRequestBytes"] = .unsigned(maxRequestBytes) }
        if let maxResponseBytes { object["maxResponseBytes"] = .unsigned(maxResponseBytes) }
        if let redirects { object["redirects"] = .string(redirects) }
        if let localAuthorityPath { object["localAuthorityPath"] = .string(localAuthorityPath) }
        if let realtimeHeartbeatMs { object["realtimeHeartbeatMs"] = .unsigned(realtimeHeartbeatMs) }
        return .object(object)
    }
}

/// A closure or delegate that receives client-observable events on the MAIN
/// queue. Use `onEvent` for a closure, or set `delegate`.
public protocol SyncularClientDelegate: AnyObject {
    func syncularClient(_ client: SyncularClient, didReceive event: SyncularEvent)
}

/// The idiomatic wrapper. Construct with a schema (and optionally an explicit
/// clientId), then use the typed conveniences or the raw `command`.
public class SyncularClient {
    private var handle: OpaquePointer?
    /// Serializes ALL command dispatch (the core is thread-affine).
    private let commandQueue = DispatchQueue(label: "syncular.command")
    /// Runs the blocking `poll_event` loop.
    private let pollQueue = DispatchQueue(label: "syncular.poll")
    /// Runs the `poll_headers` loop from init to `close()`, `pause()`
    /// included: a command may need headers at any time.
    private let headerQueue = DispatchQueue(label: "syncular.headers")
    /// Where delivered events run (default: main).
    private let deliveryQueue: DispatchQueue
    private let pollLock = NSLock()
    private var pollRunning = false
    /// Signals when a started poll loop has fully exited its `poll_event` call.
    /// `stopPollLoop()`/`close()` wait on this so the core handle is NEVER freed
    /// while a thread blocks inside `poll_event` (which would drop the core's
    /// event-queue condvar under a waiter → a use-after-free panic).
    private var pollDone: DispatchSemaphore?
    private var closed = false
    /// Guarded by `pollLock`; the header loop signals `headersDone` on exit.
    private var headersRunning = false
    private var headersDone: DispatchSemaphore?
    /// Held while `provideHeaders` uses the handle and while `close()` frees
    /// it. `provideHeaders` cannot take `commandQueue`: the command waiting
    /// for the headers holds it.
    private let handleLock = NSLock()
    private let headerSource: (@Sendable (_ rejected: [String: String]?, _ context: SyncularHeaderContext) async throws -> [String: String])?

    /// A closure invoked on `deliveryQueue` (main by default) per event.
    public var onEvent: ((SyncularEvent) -> Void)?
    /// A delegate invoked on `deliveryQueue` per event.
    public weak var delegate: SyncularClientDelegate?

    // MARK: - Construction

    /// Create the native core and issue `create` with the given schema.
    /// Starts the background event poll loop. Throws if the core cannot be
    /// constructed or `create` fails.
    ///
    /// - Parameters:
    ///   - clientId: optional explicit stable id. When nil, the core creates
    ///     and persists one in the database.
    ///   - schema: the generated schema JSON (from typegen), as a `JSONValue`.
    ///   - config: transport + db path configuration.
    ///   - limits: optional §4.2 client limits, forwarded to `create`.
    ///   - deliveryQueue: where events are delivered (default `.main`).
    public init(
        clientId: String? = nil,
        schema: JSONValue,
        config: SyncularConfig = SyncularConfig(),
        limits: JSONValue? = nil,
        deliveryQueue: DispatchQueue = .main
    ) throws {
        self.deliveryQueue = deliveryQueue
        self.headerSource = config.headers
        if config.baseUrl != nil && config.headers == nil {
            throw SyncularError(
                code: "client.headers_required",
                message: "a client with baseUrl needs a headers source"
            )
        }
        let configJSON = try config.newConfigJSON().encodedString()
        guard let created = configJSON.withCString({ syncular_client_new($0) }) else {
            throw SyncularError(
                code: "client.failed",
                message: "syncular_client_new returned null (malformed config or unsupported transport)"
            )
        }
        self.handle = OpaquePointer(created)

        var createParams: [String: JSONValue] = ["schema": schema]
        if let clientId { createParams["clientId"] = .string(clientId) }
        if let dbPath = config.dbPath { createParams["dbPath"] = .string(dbPath) }
        if let limits { createParams["limits"] = limits }
        _ = try command(method: "create", params: .object(createParams))

        startPollLoop()
        if headerSource != nil {
            headersRunning = true
            let done = DispatchSemaphore(value: 0)
            headersDone = done
            headerQueue.async { [weak self] in
                self?.runHeaderLoop()
                done.signal()
            }
        }
    }

    deinit {
        close()
    }

    // MARK: - Raw command

    /// Run one raw JSON command through the core. Returns the `result` value,
    /// or throws `SyncularError` on an `{error}` reply. Serialized on the
    /// command queue (the core is thread-affine).
    @discardableResult
    public func command(method: String, params: JSONValue) throws -> JSONValue {
        let request = JSONValue.object(["method": .string(method), "params": params])
        let requestJSON = try request.encodedString()
        let reply: JSONValue = try commandQueue.sync {
            guard let handle = self.handle, !self.closed else {
                throw SyncularError(code: "client.closed", message: "client is closed")
            }
            let replyPtr = requestJSON.withCString {
                syncular_client_command(UnsafeMutableRawPointer(handle), $0)
            }
            guard let replyPtr else {
                throw SyncularError(code: "client.failed", message: "null reply (null handle)")
            }
            defer { syncular_free_string(replyPtr) }
            let replyString = String(cString: replyPtr)
            return try JSONValue(decoding: replyString)
        }
        if case let .object(fields) = reply, let error = fields["error"],
           case let .object(errorFields) = error {
            let code = errorFields["code"]?.stringValue ?? "client.failed"
            let message = errorFields["message"]?.stringValue ?? "command failed"
            throw SyncularError(code: code, message: message, details: errorFields["details"])
        }
        if case let .object(fields) = reply, let result = fields["result"] {
            return result
        }
        // Defensive: a well-formed core always returns {result} or {error}.
        return reply
    }

    // MARK: - Typed conveniences (mirror the command surface)

    /// Apply local mutations optimistically; returns the client commit id.
    /// Works OFFLINE — the row is visible immediately via `readRows`/`query`.
    @discardableResult
    public func mutate(_ mutations: [JSONValue]) throws -> String {
        let result = try command(method: "mutate", params: .object(["mutations": .array(mutations)]))
        guard case let .object(fields) = result, let id = fields["clientCommitId"]?.stringValue else {
            throw SyncularError(code: "client.failed", message: "mutate returned no clientCommitId")
        }
        return id
    }

    // MARK: - Native CRDT (SPEC.md §5.10.5; needs the plugin/FFI `crdt-yjs` feature)

    /// Materialize the collaborative text of a `crdt` column — the app-visible
    /// value decoded from the stored (server-merged) Yjs bytes. `name` selects
    /// the shared text inside the doc (default `"text"`). An absent row / NULL
    /// column is the empty document (empty string).
    public func crdtText(
        table: String,
        rowId: String,
        column: String,
        name: String = "text"
    ) throws -> String {
        let result = try command(
            method: "crdtText",
            params: .object([
                "table": .string(table), "rowId": .string(rowId),
                "column": .string(column), "name": .string(name),
            ])
        )
        guard case let .object(fields) = result, let text = fields["text"]?.stringValue else {
            throw SyncularError(code: "client.failed", message: "crdtText returned no text")
        }
        return text
    }

    /// Insert `value` at UTF-16 offset `index` in a `crdt` column's text and
    /// push the resulting Yjs update through the normal (baseVersion-less)
    /// mutate path. Returns the enqueued `clientCommitId`.
    @discardableResult
    public func crdtInsertText(
        table: String,
        rowId: String,
        column: String,
        index: Int,
        value: String,
        name: String = "text"
    ) throws -> String {
        try crdtCommitId(method: "crdtInsertText", params: [
            "table": .string(table), "rowId": .string(rowId),
            "column": .string(column), "name": .string(name),
            "index": .number(Double(index)), "value": .string(value),
        ])
    }

    /// Delete `len` UTF-16 code units at offset `index` in a `crdt` column's
    /// text and push the resulting update. Returns the `clientCommitId`.
    @discardableResult
    public func crdtDeleteText(
        table: String,
        rowId: String,
        column: String,
        index: Int,
        len: Int,
        name: String = "text"
    ) throws -> String {
        try crdtCommitId(method: "crdtDeleteText", params: [
            "table": .string(table), "rowId": .string(rowId),
            "column": .string(column), "name": .string(name),
            "index": .number(Double(index)), "len": .number(Double(len)),
        ])
    }

    /// Escape hatch: apply an arbitrary Yjs update (bytes the app produced with
    /// its own model) onto a `crdt` column and push the resulting state.
    @discardableResult
    public func crdtApplyUpdate(
        table: String,
        rowId: String,
        column: String,
        update: [UInt8]
    ) throws -> String {
        try crdtCommitId(method: "crdtApplyUpdate", params: [
            "table": .string(table), "rowId": .string(rowId),
            "column": .string(column),
            "update": Self.bytes(update),
        ])
    }

    /// The `{"$bytes":"<hex>"}` driver form of raw bytes.
    private static func bytes(_ value: [UInt8]) -> JSONValue {
        .object(["$bytes": .string(value.map { String(format: "%02x", $0) }.joined())])
    }

    private func crdtCommitId(method: String, params: [String: JSONValue]) throws -> String {
        let result = try command(method: method, params: .object(params))
        guard case let .object(fields) = result, let id = fields["clientCommitId"]?.stringValue
        else {
            throw SyncularError(code: "client.failed", message: "\(method) returned no clientCommitId")
        }
        return id
    }

    /// Register one unit (SPEC §4.1): one value per scope variable. Returns
    /// the unit id derived from the scope map. Local; sync fills it.
    @discardableResult
    public func subscribe(scopes: [String: String]) throws -> String {
        let result = try command(method: "subscribe", params: .object(["scopes": Self.scopeMap(scopes)]))
        guard let id = result["id"]?.stringValue else {
            throw SyncularError(code: "client.invalid_host_response", message: "subscribe returned no id")
        }
        return id
    }

    /// Register several units in one local transaction; returns their ids.
    @discardableResult
    public func subscribeMany(units: [[String: String]]) throws -> [String] {
        let result = try command(
            method: "subscribeMany",
            params: .object(["units": .array(units.map(Self.scopeMap))])
        )
        return try Self.strings(result["ids"], "subscribeMany ids")
    }

    /// Release the explicit reference to a unit; its rows stay.
    public func unsubscribe(id: String) throws {
        _ = try command(method: "unsubscribe", params: .object(["id": .string(id)]))
    }

    /// Every registered unit record in registration order (SPEC §4.1).
    public func units() throws -> [JSONValue] {
        guard let units = try command(method: "units", params: .object([:]))["units"]?.arrayValue else {
            throw SyncularError(code: "client.invalid_host_response", message: "units missing")
        }
        return units
    }

    /// One unit record, or nil when the id is not registered.
    public func unit(id: String) throws -> JSONValue? {
        let unit = try command(method: "unit", params: .object(["id": .string(id)]))["unit"]
        return unit == .null ? nil : unit
    }

    /// One unit's persisted catch-up state (SPEC §7.5): `known` or `unknown`.
    public func unitCatchup(id: String) throws -> JSONValue {
        let result = try command(
            method: "snapshotRead",
            params: .object(["statements": .array([]), "units": .array([.string(id)])])
        )
        guard let catchup = result["units"]?.arrayValue?.first else {
            throw SyncularError(code: "client.invalid_host_response", message: "unit catch-up missing")
        }
        return catchup
    }

    /// Set the windowed-in values of a window base (SPEC §4.8), one unit per
    /// value of `variable`, each sharing `fixedScopes`.
    public func setWindow(variable: String, fixedScopes: [String: String] = [:], units: [String]) throws {
        _ = try command(method: "setWindow", params: .object([
            "base": Self.windowBase(variable, fixedScopes),
            "units": .array(units.map(JSONValue.string)),
        ]))
    }

    /// The window's units and the subset whose bootstrap is still pending.
    public func windowState(variable: String, fixedScopes: [String: String] = [:]) throws -> (units: [String], pending: [String]) {
        let result = try command(
            method: "windowState",
            params: .object(["base": Self.windowBase(variable, fixedScopes)])
        )
        return (try Self.strings(result["units"], "window units"), try Self.strings(result["pending"], "window pending"))
    }

    /// A host string list; anything else is `client.invalid_host_response`.
    private static func strings(_ value: JSONValue?, _ field: String) throws -> [String] {
        guard let items = value?.arrayValue else {
            throw SyncularError(code: "client.invalid_host_response", message: "\(field) missing")
        }
        return try items.map {
            guard let item = $0.stringValue else {
                throw SyncularError(code: "client.invalid_host_response", message: "\(field) entry is not a string")
            }
            return item
        }
    }

    private static func scopeMap(_ scopes: [String: String]) -> JSONValue {
        .object(scopes.mapValues(JSONValue.string))
    }

    private static func windowBase(_ variable: String, _ fixedScopes: [String: String]) -> JSONValue {
        .object(["variable": .string(variable), "fixedScopes": scopeMap(fixedScopes)])
    }

    /// Add keys to the active encryption keyring, keyed by key id. Rows
    /// encrypted under an added key decrypt from then on; the keys already in
    /// the keyring stay.
    public func addEncryptionKeys(_ keys: [String: [UInt8]]) throws {
        _ = try command(
            method: "addEncryptionKeys",
            params: .object(["keys": .object(keys.mapValues(Self.bytes))])
        )
    }

    // MARK: - Local authority (SPEC.md §12; needs `localAuthorityPath` in the config)

    /// Where a client configured with `localAuthorityPath` stands.
    public enum LocalAuthorityState: String, Sendable {
        /// Rounds run against the in-process authority.
        case local
        /// An attach is uploading the authority's live rows to `baseUrl`.
        case attaching
        /// The attach completed; rounds run against `baseUrl`.
        case attached
    }

    /// The local authority state, or nil when the client has no local authority.
    public func localAuthorityState() throws -> LocalAuthorityState? {
        let result = try command(method: "localAuthorityState", params: .object([:]))
        guard let state = result["state"] else {
            throw SyncularError(code: "client.invalid_host_response", message: "local authority state missing")
        }
        if state == .null { return nil }
        guard let raw = state.stringValue, let parsed = LocalAuthorityState(rawValue: raw) else {
            throw SyncularError(
                code: "client.invalid_host_response",
                message: "unknown local authority state",
                details: state
            )
        }
        return parsed
    }

    /// Upload the local authority's live rows to `baseUrl` (with the headers
    /// from `SyncularConfig.headers`) and switch rounds to the server. Throws
    /// `sync.attach_rejected` (reason in `details`) when the server refuses, and
    /// `client.local_authority_unconfigured` without `localAuthorityPath` or `baseUrl`.
    public func attachLocalAuthority() throws {
        _ = try command(method: "attachLocalAuthority", params: .object([:]))
    }

    /// Roll back an attach that has not completed and return to `local`.
    public func abandonLocalAuthorityAttach() throws {
        _ = try command(method: "abandonLocalAuthorityAttach", params: .object([:]))
    }

    /// Run one sync round against the server (needs `native-transport`).
    @discardableResult
    public func sync() throws -> JSONValue {
        try command(method: "sync", params: .object([:]))
    }

    /// Drive sync to quiescence (needs `native-transport`).
    @discardableResult
    public func syncUntilIdle(maxRounds: Int? = nil, timeoutMs: Int? = nil) throws -> JSONValue {
        var p: [String: JSONValue] = [:]
        if let maxRounds { p["maxRounds"] = .number(Double(maxRounds)) }
        if let timeoutMs { p["timeoutMs"] = .number(Double(timeoutMs)) }
        return try command(method: "syncUntilIdle", params: .object(p))
    }

    /// Prove every retained base after a completed post-rejection pull.
    public func proveCurrentBase(outcome: JSONValue, maxRounds: Int? = nil) throws -> JSONValue {
        var p: [String: JSONValue] = ["outcome": outcome]
        if let maxRounds { p["maxRounds"] = .number(Double(maxRounds)) }
        return try command(method: "proveCurrentBase", params: .object(p))
    }

    /// Record a held replacement for an active conflict or rejection
    /// (SPEC.md §7.2.2) and return its client commit id. Without
    /// `replacement` the outcome's own operations are kept; a later idle drive
    /// writes or refuses the decision.
    public func replaceCommitOutcome(_ outcome: JSONValue, replacement: [JSONValue]? = nil) throws -> String {
        var params: [String: JSONValue] = [
            "clientCommitId": outcome["clientCommitId"] ?? .null,
            "sequence": outcome["sequence"] ?? .null,
        ]
        if let replacement { params["replacement"] = .array(replacement) }
        let result = try command(method: "replaceCommitOutcome", params: .object(params))
        guard let id = result["clientCommitId"]?.stringValue else {
            throw SyncularError(code: "client.failed", message: "replaceCommitOutcome returned no clientCommitId")
        }
        return id
    }

    /// Read all locally-visible rows of a table as `RowState` objects
    /// (`{rowId, version, values}`; `version == -1` = optimistic, offline). See
    /// `query` for a flat column-shaped read.
    public func readRows(table: String) throws -> [JSONValue] {
        let result = try command(method: "readRows", params: .object(["table": .string(table)]))
        guard case let .array(rows)? = result["rows"] else {
            throw SyncularError(code: "client.invalid_host_response", message: "rows missing")
        }
        return rows
    }

    /// Current pending client commit ids (the offline outbox — non-empty after
    /// a local `mutate` until sync drains it). The honest offline "unsynced
    /// work" signal (the status snapshot also includes server-push scheduling intent).
    public func pendingCommitIds() throws -> [String] {
        try Self.strings(try command(method: "pendingCommitIds", params: .object([:]))["ids"], "commit ids")
    }

    /// Run arbitrary read-only SQL over the local visible tables (the live-query
    /// fast path). Params ride as driver value forms; bytes as `{"$bytes":hex}`.
    public func query(_ sql: String, params: [JSONValue] = []) throws -> [JSONValue] {
        let result = try command(
            method: "query",
            params: .object(["sql": .string(sql), "params": .array(params)])
        )
        guard case let .array(rows)? = result["rows"] else {
            throw SyncularError(code: "client.invalid_host_response", message: "rows missing")
        }
        return rows
    }

    /// Atomically read rows, coverage, and the local revision.
    public func querySnapshot(_ sql: String, params: [JSONValue] = [], coverage: [JSONValue] = []) throws -> JSONValue {
        try command(method: "querySnapshot", params: .object(["sql": .string(sql), "params": .array(params), "coverage": .array(coverage)]))
    }

    /// One read for outbox count, upgrade state, lease, schema floor, and sync-needed state.
    public func statusSnapshot() throws -> JSONValue {
        try command(method: "statusSnapshot", params: .object([:]))
    }

    /// The version 2 privacy-safe diagnostics snapshot (SPEC §7.6).
    public func diagnosticsSnapshot() throws -> JSONValue {
        try command(method: "diagnosticsSnapshot", params: .object([:]))
    }

    /// One commit's delivery status (SPEC §7.5): `pending`, `known` with its outcome, or `unknown`.
    public func commitDelivery(clientCommitId: String) throws -> JSONValue {
        try command(method: "commitDelivery", params: .object(["clientCommitId": .string(clientCommitId)]))
    }

    public func commitOutcomes(_ query: JSONValue = .object([:])) throws -> [JSONValue] {
        let result = try command(method: "commitOutcomes", params: .object(["query": query]))
        guard let outcomes = result["outcomes"]?.arrayValue else {
            throw SyncularError(code: "client.invalid_host_response", message: "commit outcomes missing")
        }
        return outcomes
    }

    public func resolveCommitOutcome(_ input: JSONValue) throws -> JSONValue {
        let result = try command(method: "resolveCommitOutcome", params: .object(["input": input]))
        guard let outcome = result["outcome"] else {
            throw SyncularError(code: "client.invalid_host_response", message: "resolved commit outcome missing")
        }
        return outcome
    }

    public func rejections() throws -> [JSONValue] {
        let result = try command(method: "rejections", params: .object([:]))
        guard let rejections = result["rejections"]?.arrayValue else {
            throw SyncularError(code: "client.invalid_host_response", message: "rejections missing")
        }
        return rejections
    }

    /// Current conflicts (§6).
    public func conflicts() throws -> [JSONValue] {
        let result = try command(method: "conflicts", params: .object([:]))
        guard case let .array(list)? = result["conflicts"] else {
            throw SyncularError(code: "client.invalid_host_response", message: "conflicts missing")
        }
        return list
    }

    /// Presence peers for a scope key (§8.6).
    public func presence(scopeKey: String) throws -> [JSONValue] {
        let result = try command(method: "presence", params: .object(["scopeKey": .string(scopeKey)]))
        guard case let .array(peers)? = result["peers"] else {
            throw SyncularError(code: "client.invalid_host_response", message: "peers missing")
        }
        return peers
    }

    /// Publish (or clear, with `nil`) a presence doc for a scope key.
    public func setPresence(scopeKey: String, doc: JSONValue?) throws {
        _ = try command(
            method: "setPresence",
            params: .object(["scopeKey": .string(scopeKey), "doc": doc ?? .null])
        )
    }

    /// Open the realtime socket (needs `native-transport`).
    public func connectRealtime() throws {
        _ = try command(method: "connectRealtime", params: .object([:]))
    }

    /// Close the realtime socket.
    public func disconnectRealtime() throws {
        _ = try command(method: "disconnectRealtime", params: .object([:]))
    }

    // MARK: - Lifecycle (owned by the wrapper)

    /// Pause background activity — stop the event poll loop and disconnect the
    /// realtime socket. Call from `applicationDidEnterBackground` (or a
    /// connectivity-lost handler). The database and pending outbox are intact;
    /// mutations still queue offline. `resume()` restarts the loop and socket.
    ///
    /// Honest scope: the core has no single "stop everything" command, so pause
    /// = stop-poll-loop + `disconnectRealtime`. It does not tear down the owning
    /// HTTP transport (there is no persistent HTTP connection to hold). See the
    /// README's lifecycle section.
    public func pause() {
        stopPollLoop()
        // Best-effort: a lean/offline core has no socket; ignore the failure.
        try? disconnectRealtime()
    }

    /// Resume after `pause()` — reconnect realtime (if a transport is present)
    /// and restart the event poll loop.
    public func resume() {
        try? connectRealtime()
        startPollLoop()
    }

    /// Close the core, releasing its database, transport, and socket thread.
    /// Idempotent. After close, commands throw `client.closed`.
    public func close() {
        stopPollLoop()
        pollLock.lock()
        headersRunning = false
        let headersDone = self.headersDone
        self.headersDone = nil
        pollLock.unlock()
        // The header loop polls with a 25 ms timeout, so it observes the flag
        // promptly; the handle is freed only after it left `poll_headers`.
        headersDone?.wait()
        commandQueue.sync {
            handleLock.lock()
            defer { handleLock.unlock() }
            guard !self.closed, let handle = self.handle else { return }
            self.closed = true
            syncular_client_close(UnsafeMutableRawPointer(handle))
            self.handle = nil
        }
    }

    // MARK: - Event poll loop

    private func startPollLoop() {
        pollLock.lock()
        if pollRunning || closed { pollLock.unlock(); return }
        pollRunning = true
        let done = DispatchSemaphore(value: 0)
        pollDone = done
        pollLock.unlock()

        pollQueue.async { [weak self] in
            self?.runPollLoop()
            done.signal()
        }
    }

    /// Stop the poll loop and BLOCK until it has exited its current
    /// `poll_event` call. Blocking here is what makes `close()` safe: the core
    /// handle is only freed once no thread is inside `poll_event`.
    private func stopPollLoop() {
        pollLock.lock()
        let wasRunning = pollRunning
        pollRunning = false
        let done = pollDone
        pollDone = nil
        pollLock.unlock()
        if wasRunning {
            // The loop uses a short (25 ms) bounded timeout, so it observes the
            // cleared flag and signals promptly.
            done?.wait()
        }
    }

    private func runPollLoop() {
        while true {
            pollLock.lock()
            let running = pollRunning
            pollLock.unlock()
            if !running { return }

            // The handle is only freed by `close()`, which first calls
            // `stopPollLoop()` and waits for THIS loop to exit — so `handle`
            // stays valid for the whole `poll_event` call below.
            guard let handle = self.handle else { return }
            // 25 ms bounded wait: responsive to stop, cheap when idle.
            let eventPtr = syncular_client_poll_event(UnsafeMutableRawPointer(handle), 25)
            guard let eventPtr else { continue }
            let eventString = String(cString: eventPtr)
            syncular_free_string(eventPtr)
            // `close()` joins this loop before it closes the client, so the
            // drain cannot fail with `client.closed` here.
            try? handleEvent(eventString)
        }
    }

    /// Answer a `realtime-wake` with `drainRealtime` through `command`; deliver
    /// any other event on `deliveryQueue`.
    func handleEvent(_ eventString: String) throws {
        guard let value = try? JSONValue(decoding: eventString),
              case let .object(fields) = value,
              let type = fields["type"]?.stringValue else {
            return
        }
        if type == "realtime-wake" {
            try command(method: "drainRealtime", params: .object([:]))
            return
        }
        let event = SyncularEvent(type: type, payload: fields)
        deliveryQueue.async { [weak self] in
            guard let self else { return }
            self.onEvent?(event)
            self.delegate?.syncularClient(self, didReceive: event)
        }
    }

    // MARK: - Header channel

    private func runHeaderLoop() {
        while true {
            pollLock.lock()
            let running = headersRunning
            pollLock.unlock()
            if !running { return }
            // `close()` waits for this loop to exit before it frees the handle.
            guard let handle = self.handle else { return }
            guard let requestPtr = syncular_client_poll_headers(UnsafeMutableRawPointer(handle), 25) else {
                continue
            }
            let request = String(cString: requestPtr)
            syncular_free_string(requestPtr)
            answerHeaders(request)
        }
    }

    /// Run the headers source for one
    /// `{"requestId":n,"rejected":...,"clientId":...,"round":...,"target":...}`
    /// request in a `Task`, so the loop keeps polling while it runs, and
    /// provide its result. A request missing `clientId` or `target` receives
    /// a causeless refusal.
    func answerHeaders(_ requestString: String) {
        guard let request = try? JSONValue(decoding: requestString),
              let requestId = request["requestId"]?.numberValue.flatMap({ UInt64(exactly: $0) }) else {
            return
        }
        guard let clientId = request["clientId"]?.stringValue,
              let target = request["target"]?.stringValue else {
            provideHeaders(requestId: requestId, answer: .null)
            return
        }
        let rejected = request["rejected"]?.objectValue?.compactMapValues(\.stringValue)
        let context = SyncularHeaderContext(
            clientId: clientId,
            round: request["round"]?.numberValue.flatMap { Int(exactly: $0) },
            target: target
        )
        let source = headerSource
        Task { [weak self] in
            let answer: JSONValue
            do {
                let headers = try await source?(rejected, context)
                answer = headers.map { .object($0.mapValues(JSONValue.string)) } ?? .null
            } catch let refusal as SyncularHeaderRefusal {
                answer = refusal.cause.map { .object(["refused": .object(["cause": .string($0)])]) } ?? .null
            } catch {
                answer = .null
            }
            self?.provideHeaders(requestId: requestId, answer: answer)
        }
    }

    /// Hand the header answer to the core while the client is open.
    func provideHeaders(requestId: UInt64, answer: JSONValue) {
        guard let json = try? answer.encodedString() else { return }
        handleLock.lock()
        defer { handleLock.unlock() }
        guard !closed, let handle else { return }
        let reply = json.withCString {
            syncular_client_provide_headers(UnsafeMutableRawPointer(handle), requestId, $0)
        }
        if let reply { syncular_free_string(reply) }
    }
}
