package dev.syncular

import java.lang.foreign.MemorySegment
import java.util.concurrent.Executors
import java.math.BigDecimal

/**
 * An event surfaced by the native core's `poll_event`: an exact revisioned
 * `change` batch, explicit `sync-intent`, ephemeral `presence`, a
 * `scopes-changed` notice (SPEC §8.7: run the app's unit discovery), or a
 * privacy-safe `diagnostics` snapshot. The full decoded object is preserved;
 * [type] is lifted for switching.
 */
data class SyncularEvent(val type: String, val payload: JsonValue)

/** A listener for client-observable events (invoked on the poll thread's
 * delivery — the caller marshals to its UI thread as needed). */
fun interface SyncularEventListener {
    fun onEvent(event: SyncularEvent)
}

/**
 * The error a `{error}` reply surfaces: a stable [code], a [message], and the
 * structured [details] the core attaches (null when it sends none).
 */
class SyncularException(val code: String, message: String, val details: JsonValue? = null) : RuntimeException(message)

/**
 * The request a header source answers for: the client, the sync round's
 * sequence number (the `attempt` progress reports; null outside a round), and
 * what the request reaches: `"sync"`, `"segment"`, `"blob"` or `"realtime"`.
 */
data class SyncularHeaderContext(val clientId: String, val round: Long?, val target: String)

/** Throw from a header source to refuse with an optional fixed cause code. */
class SyncularHeaderRefusal(val causeCode: String? = null) : RuntimeException("the header source refused the request") {
    init {
        if (causeCode != null &&
            (causeCode.length > 64 || !Regex("[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+").matches(causeCode))
        ) {
            throw SyncularException("sync.invalid_request", "invalid header refusal cause code")
        }
    }
}

/**
 * Produces the native transport's request headers (auth, tenant, …). The core
 * asks before a host-authenticated request and once more after the server
 * refuses them (401 or a realtime auth close), passing the refused headers as
 * [rejected]; otherwise [rejected] is null. [context] names the client, round
 * and target of the request. The client polls the core's header
 * channel on its own thread and calls the source on a further thread while the
 * command that needs the headers blocks, so the source may block, but it must
 * not wait for the thread that issued that command. A thrown exception
 * fails that request with retryable `sync.auth_required`, as does an answer
 * later than 30 s. Throw [SyncularHeaderRefusal] to include a cause code.
 */
fun interface SyncularHeaderSource {
    fun headers(rejected: Map<String, String>?, context: SyncularHeaderContext): Map<String, String>
}

/** A window base's units and the subset whose bootstrap is still pending (SPEC §4.8). */
data class WindowState(val units: List<String>, val pending: List<String>)

/**
 * Configuration for a [SyncularClient]. [baseUrl] engages the native HTTP+WS
 * transport (only in a `native-transport` core build); omit it for the
 * dependency-lean, offline-first local core. [dbPath] installs a file-backed
 * SQLite database for persistence across launches; omit for in-memory.
 *
 * A byte or millisecond bound is a `u64` in the core and must arrive exactly:
 * [newConfigJson] refuses a bound that would have to be rounded.
 */
data class SyncularConfig(
    val baseUrl: String? = null,
    val wsUrl: String? = null,
    /** The header source of the native transport; required with [baseUrl]. */
    val headers: SyncularHeaderSource? = null,
    val dbPath: String? = null,
    /** Silence bound for one HTTP request, in milliseconds: no step or wait between body bytes may exceed it. */
    val requestTimeoutMs: Long? = null,
    /** One monotonic deadline for the total time of a sync round, in milliseconds; it also fails a slow transfer that is still progressing. */
    val roundDeadlineMs: Long? = null,
    /** Largest HTTP request body the transport sends, in bytes. */
    val maxRequestBytes: Long? = null,
    /** Largest decoded HTTP response body the transport accepts, in bytes. */
    val maxResponseBytes: Long? = null,
    /** Redirect handling: `"deny"` (default) or `"follow"`. */
    val redirects: String? = null,
    /** Path to the local authority's own SQLite file (SPEC §12), never [dbPath]. Rounds run against the in-process authority until [SyncularClient.attachLocalAuthority] completes, then against [baseUrl]. Null leaves the client server-attached from the start. */
    val localAuthorityPath: String? = null,
    /** Interval the server sends realtime heartbeats at, in milliseconds (default 30000). The transport treats twice this interval of silence as a lost socket. */
    val realtimeHeartbeatMs: Long? = null,
) {
    /** The `syncular_client_new` config JSON (transport fields only). */
    internal fun newConfigJson(): JsonValue {
        val fields = LinkedHashMap<String, JsonValue>()
        baseUrl?.let { fields["baseUrl"] = JsonValue.of(it) }
        wsUrl?.let { fields["wsUrl"] = JsonValue.of(it) }
        requestTimeoutMs?.let { fields["requestTimeoutMs"] = exactPolicyBound("requestTimeoutMs", it) }
        roundDeadlineMs?.let { fields["roundDeadlineMs"] = exactPolicyBound("roundDeadlineMs", it) }
        maxRequestBytes?.let { fields["maxRequestBytes"] = exactPolicyBound("maxRequestBytes", it) }
        maxResponseBytes?.let { fields["maxResponseBytes"] = exactPolicyBound("maxResponseBytes", it) }
        redirects?.let { fields["redirects"] = JsonValue.of(it) }
        localAuthorityPath?.let { fields["localAuthorityPath"] = JsonValue.of(it) }
        realtimeHeartbeatMs?.let { fields["realtimeHeartbeatMs"] = exactPolicyBound("realtimeHeartbeatMs", it) }
        return JsonValue.Obj(fields)
    }

    /**
     * A policy bound is a `u64` in the core, so it has to arrive exactly. A
     * `Long` above 2^53 that needs rounding is refused here: it would
     * otherwise be serialized as a nearby value and the transport would
     * enforce a different bound than the caller configured.
     */
    private fun exactPolicyBound(name: String, value: Long): JsonValue {
        require(BigDecimal.valueOf(value.toDouble()).compareTo(BigDecimal.valueOf(value)) == 0) {
            "SyncularConfig.$name=$value has no exact number representation; configure a bound that does"
        }
        return JsonValue.of(value.toDouble())
    }
}

/**
 * An idiomatic Kotlin/JVM wrapper over the syncular-ffi C core, via FFM
 * (java.lang.foreign, JDK 22+) — see [SyncularFfi]. Deliberately THIN: it owns
 * the opaque handle, marshals JSON, exposes typed conveniences over the common
 * commands, and runs the `poll_event` loop on a background thread delivering to
 * a registered listener.
 *
 * Thread-affinity: the core is thread-affine. This wrapper serializes ALL
 * command dispatch through `commandLock`. The poll thread drains the core's
 * separate blocking event queue. `close()` wakes both
 * native poll channels and drains in-flight calls before freeing the handle.
 */
class SyncularClient private constructor(
    private var handle: MemorySegment,
    private val headerSource: SyncularHeaderSource?,
) : AutoCloseable {
    private val commandLock = Any()
    /** Guards handle entry and event pump identity. Header answers skip commandLock. */
    private val handleLock = Any()
    private val eventPollLock = Any()
    private val headerPollLock = Any()
    private val pollExecutor = Executors.newSingleThreadExecutor { task ->
        Thread(task, "syncular-poll").apply { isDaemon = true }
    }
    private var eventLoop: Any? = null

    /** The event listener (invoked on the poll thread). Set before/after init. */
    @Volatile var listener: SyncularEventListener? = null

    companion object {
        /**
         * Create the native core and issue `create` with the given schema,
         * then start the event poll loop.
         *
         * @param clientId optional explicit stable id. When null, the core
         *   creates and persists one in the database.
         * @param schema the generated schema JSON.
         * @param config transport + db path configuration.
         * @param limits optional §4.2 client limits, forwarded to `create`.
         */
        @JvmStatic
        @JvmOverloads
        fun create(
            clientId: String? = null,
            schema: JsonValue,
            config: SyncularConfig = SyncularConfig(),
            limits: JsonValue? = null,
        ): SyncularClient {
            if (config.baseUrl != null && config.headers == null) {
                throw SyncularException("client.headers_required", "a client with baseUrl needs a headers source")
            }
            val handle = SyncularFfi.clientNew(config.newConfigJson().encode())
            if (handle.address() == 0L) {
                throw SyncularException(
                    "client.failed",
                    "syncular_client_new returned null (malformed config or unsupported transport)",
                )
            }
            val client = SyncularClient(handle, config.headers)
            val createParams = LinkedHashMap<String, JsonValue>()
            clientId?.let { createParams["clientId"] = JsonValue.of(it) }
            createParams["schema"] = schema
            config.dbPath?.let { createParams["dbPath"] = JsonValue.of(it) }
            limits?.let { createParams["limits"] = it }
            client.command("create", JsonValue.Obj(createParams))
            client.startPollLoop()
            if (config.headers != null) {
                Thread({ client.runHeaderLoop() }, "syncular-headers").apply {
                    isDaemon = true
                    start()
                }
            }
            return client
        }
    }

    // -- Raw command -----------------------------------------------------------

    /**
     * Run one raw JSON command through the core. Returns the `result` value, or
     * throws [SyncularException] on an `{error}` reply. Serialized (the core is
     * thread-affine).
     */
    fun command(method: String, params: JsonValue): JsonValue {
        val request = JsonValue.obj("method" to JsonValue.of(method), "params" to params)
        val replyJson = synchronized(commandLock) {
            val current = synchronized(handleLock) {
                if (handle == MemorySegment.NULL) throw SyncularException("client.closed", "client is closed")
                handle
            }
            SyncularFfi.clientCommand(current, request.encode())
                ?: throw SyncularException("client.failed", "null reply (null handle)")
        }
        val reply = JsonValue.parse(replyJson)
        reply["error"]?.let { error ->
            val code = error["code"]?.string ?: "client.failed"
            val message = error["message"]?.string ?: "command failed"
            throw SyncularException(code, message, error["details"])
        }
        return reply["result"] ?: reply
    }

    // -- Typed conveniences (mirror the command surface) -----------------------

    /** Apply local mutations optimistically; returns the client commit id.
     *  Works OFFLINE — the row is visible immediately via readRows/query. */
    fun mutate(mutations: List<JsonValue>): String {
        val result = command("mutate", JsonValue.obj("mutations" to JsonValue.arr(mutations)))
        return result["clientCommitId"]?.string
            ?: throw SyncularException("client.failed", "mutate returned no clientCommitId")
    }

    // -- Native CRDT (SPEC.md §5.10.5; needs the FFI `crdt-yjs` feature) --------

    /** Materialize a `crdt` column's collaborative text — decoded from the
     *  stored (server-merged) Yjs bytes. `name` selects the shared text
     *  (default `"text"`). Absent row / NULL column = empty document. */
    @JvmOverloads
    fun crdtText(table: String, rowId: String, column: String, name: String = "text"): String {
        val result = command(
            "crdtText",
            JsonValue.obj(
                "table" to JsonValue.of(table), "rowId" to JsonValue.of(rowId),
                "column" to JsonValue.of(column), "name" to JsonValue.of(name),
            ),
        )
        return result["text"]?.string
            ?: throw SyncularException("client.failed", "crdtText returned no text")
    }

    /** Insert `value` at UTF-16 offset `index` in a `crdt` column's text and
     *  push the resulting Yjs update (baseVersion-less). Returns the commit id. */
    @JvmOverloads
    fun crdtInsertText(
        table: String,
        rowId: String,
        column: String,
        index: Int,
        value: String,
        name: String = "text",
    ): String = crdtCommitId(
        "crdtInsertText",
        JsonValue.obj(
            "table" to JsonValue.of(table), "rowId" to JsonValue.of(rowId),
            "column" to JsonValue.of(column), "name" to JsonValue.of(name),
            "index" to JsonValue.of(index), "value" to JsonValue.of(value),
        ),
    )

    /** Delete `len` UTF-16 code units at `index` in a `crdt` column's text. */
    @JvmOverloads
    fun crdtDeleteText(
        table: String,
        rowId: String,
        column: String,
        index: Int,
        len: Int,
        name: String = "text",
    ): String = crdtCommitId(
        "crdtDeleteText",
        JsonValue.obj(
            "table" to JsonValue.of(table), "rowId" to JsonValue.of(rowId),
            "column" to JsonValue.of(column), "name" to JsonValue.of(name),
            "index" to JsonValue.of(index), "len" to JsonValue.of(len),
        ),
    )

    /** Escape hatch: apply an arbitrary Yjs update onto a `crdt` column. */
    fun crdtApplyUpdate(table: String, rowId: String, column: String, update: ByteArray): String {
        return crdtCommitId(
            "crdtApplyUpdate",
            JsonValue.obj(
                "table" to JsonValue.of(table), "rowId" to JsonValue.of(rowId),
                "column" to JsonValue.of(column),
                "update" to bytes(update),
            ),
        )
    }

    /** The `{"$bytes":"<hex>"}` driver form of raw bytes. */
    private fun bytes(value: ByteArray): JsonValue {
        val hex = StringBuilder(value.size * 2)
        for (b in value) hex.append("%02x".format(b.toInt() and 0xff))
        return JsonValue.obj("\$bytes" to JsonValue.of(hex.toString()))
    }

    private fun crdtCommitId(method: String, params: JsonValue): String {
        val result = command(method, params)
        return result["clientCommitId"]?.string
            ?: throw SyncularException("client.failed", "$method returned no clientCommitId")
    }

    /** Register one unit (SPEC §4.1): one value per scope variable. Returns
     *  the unit id derived from the scope map. Local; sync fills it. */
    fun subscribe(scopes: Map<String, String>): String =
        command("subscribe", JsonValue.obj("scopes" to scopeMap(scopes)))["id"]?.string
            ?: throw SyncularException("client.invalid_host_response", "subscribe returned no id")

    /** Register several units in one local transaction; returns their ids. */
    fun subscribeMany(units: List<Map<String, String>>): List<String> =
        strings(command("subscribeMany", JsonValue.obj("units" to JsonValue.arr(units.map(::scopeMap))))["ids"], "subscribeMany ids")

    /** Release the explicit reference to a unit; its rows stay. */
    fun unsubscribe(id: String) {
        command("unsubscribe", JsonValue.obj("id" to JsonValue.of(id)))
    }

    /** Every registered unit record in registration order (SPEC §4.1). */
    fun units(): List<JsonValue> =
        command("units", JsonValue.Obj(emptyMap()))["units"]?.array
            ?: throw SyncularException("client.invalid_host_response", "units missing")

    /** One unit record, or null when the id is not registered. */
    fun unit(id: String): JsonValue? {
        val unit = command("unit", JsonValue.obj("id" to JsonValue.of(id)))["unit"]
            ?: throw SyncularException("client.invalid_host_response", "unit missing")
        return if (unit is JsonValue.Null) null else unit
    }

    /** One unit's persisted catch-up state (SPEC §7.5): `known` or `unknown`. */
    fun unitCatchup(id: String): JsonValue =
        command(
            "snapshotRead",
            JsonValue.obj("statements" to JsonValue.arr(emptyList()), "units" to JsonValue.arr(listOf(JsonValue.of(id)))),
        )["units"]?.array?.firstOrNull()
            ?: throw SyncularException("client.invalid_host_response", "unit catch-up missing")

    /** Set the windowed-in values of a window base (SPEC §4.8), one unit per
     *  value of [variable], each sharing [fixedScopes]. */
    @JvmOverloads
    fun setWindow(variable: String, units: List<String>, fixedScopes: Map<String, String> = emptyMap()) {
        command(
            "setWindow",
            JsonValue.obj("base" to windowBase(variable, fixedScopes), "units" to JsonValue.arr(units.map(JsonValue::of))),
        )
    }

    /** The window's units and the subset whose bootstrap is still pending. */
    @JvmOverloads
    fun windowState(variable: String, fixedScopes: Map<String, String> = emptyMap()): WindowState {
        val result = command("windowState", JsonValue.obj("base" to windowBase(variable, fixedScopes)))
        return WindowState(strings(result["units"], "window units"), strings(result["pending"], "window pending"))
    }

    private fun scopeMap(scopes: Map<String, String>): JsonValue = JsonValue.Obj(scopes.mapValues { JsonValue.of(it.value) })

    private fun windowBase(variable: String, fixedScopes: Map<String, String>): JsonValue =
        JsonValue.obj("variable" to JsonValue.of(variable), "fixedScopes" to scopeMap(fixedScopes))

    /** A host string list; anything else is `client.invalid_host_response`. */
    private fun strings(value: JsonValue?, field: String): List<String> =
        (value?.array ?: throw SyncularException("client.invalid_host_response", "$field missing")).map {
            it.string ?: throw SyncularException("client.invalid_host_response", "$field entry is not a string")
        }

    /** Add keys to the active encryption keyring, keyed by key id. Rows
     *  encrypted under an added key decrypt from then on; the keys already in
     *  the keyring stay. */
    fun addEncryptionKeys(keys: Map<String, ByteArray>) {
        command("addEncryptionKeys", JsonValue.obj("keys" to JsonValue.Obj(keys.mapValues { bytes(it.value) })))
    }

    // -- Local authority (SPEC.md §12; needs localAuthorityPath in the config) ---

    /** Where a client configured with `localAuthorityPath` stands. */
    enum class LocalAuthorityState(internal val wire: String) {
        /** Rounds run against the in-process authority. */
        LOCAL("local"),
        /** An attach is uploading the authority's live rows to `baseUrl`. */
        ATTACHING("attaching"),
        /** The attach completed; rounds run against `baseUrl`. */
        ATTACHED("attached"),
    }

    /** The local authority state, or null when the client has no local authority. */
    fun localAuthorityState(): LocalAuthorityState? {
        val state = command("localAuthorityState", JsonValue.Obj(emptyMap()))["state"]
            ?: throw SyncularException("client.invalid_host_response", "local authority state missing")
        if (state == JsonValue.Null) return null
        return LocalAuthorityState.entries.firstOrNull { it.wire == state.string }
            ?: throw SyncularException("client.invalid_host_response", "unknown local authority state", state)
    }

    /** Upload the local authority's live rows to `baseUrl` (with the headers
     *  from [SyncularConfig.headers]) and switch rounds to the server. Throws
     *  `sync.attach_rejected` (reason in `details`) when the server refuses, and
     *  `client.local_authority_unconfigured` without `localAuthorityPath` or `baseUrl`. */
    fun attachLocalAuthority() {
        command("attachLocalAuthority", JsonValue.Obj(emptyMap()))
    }

    /** Roll back an attach that has not completed and return to `local`. */
    fun abandonLocalAuthorityAttach() {
        command("abandonLocalAuthorityAttach", JsonValue.Obj(emptyMap()))
    }

    /** Run one sync round against the server (needs native-transport). Never
     *  errors out-of-band; inspect `ok`/`errorCode` on the returned object. */
    fun sync(): JsonValue = command("sync", JsonValue.Obj(emptyMap()))

    /** Drive sync to quiescence (needs native-transport). */
    @JvmOverloads
    fun syncUntilIdle(maxRounds: Int? = null, timeoutMs: Long? = null): JsonValue {
        val p = LinkedHashMap<String, JsonValue>()
        maxRounds?.let { p["maxRounds"] = JsonValue.of(it) }
        timeoutMs?.let { p["timeoutMs"] = JsonValue.of(it.toDouble()) }
        return command("syncUntilIdle", JsonValue.Obj(p))
    }

    /** Prove every retained base after a completed post-rejection pull. */
    @JvmOverloads
    fun proveCurrentBase(outcome: JsonValue, maxRounds: Int? = null): JsonValue {
        val p = linkedMapOf("outcome" to outcome)
        maxRounds?.let { p["maxRounds"] = JsonValue.of(it) }
        return command("proveCurrentBase", JsonValue.Obj(p))
    }

    /**
     * Record a held replacement for an active conflict or rejection
     * (SPEC.md §7.2.2) and return its client commit id. Without [replacement]
     * the outcome's own operations are kept; a later idle drive writes or
     * refuses the decision.
     */
    @JvmOverloads
    fun replaceCommitOutcome(outcome: JsonValue, replacement: List<JsonValue>? = null): String {
        val params = linkedMapOf(
            "clientCommitId" to (outcome["clientCommitId"] ?: JsonValue.Null),
            "sequence" to (outcome["sequence"] ?: JsonValue.Null),
        )
        replacement?.let { params["replacement"] = JsonValue.arr(it) }
        val result = command("replaceCommitOutcome", JsonValue.Obj(params))
        return result["clientCommitId"]?.string
            ?: throw SyncularException("client.failed", "replaceCommitOutcome returned no clientCommitId")
    }

    /** Read all locally-visible rows of a table as RowState objects
     *  (`{rowId, version, values}`; version -1 = optimistic/offline). */
    fun readRows(table: String): List<JsonValue> {
        val result = command("readRows", JsonValue.obj("table" to JsonValue.of(table)))
        return result["rows"]?.array ?: emptyList()
    }

    /** Run arbitrary read-only SQL over the local visible tables (the live-query
     *  fast path). Bytes ride as `{"$bytes":hex}`. Returns flat SQL rows. */
    @JvmOverloads
    fun query(sql: String, params: List<JsonValue> = emptyList()): List<JsonValue> {
        val result = command(
            "query",
            JsonValue.obj("sql" to JsonValue.of(sql), "params" to JsonValue.arr(params)),
        )
        return result["rows"]?.array ?: emptyList()
    }

    /** Pending client commit ids (the offline outbox — non-empty after a local
     *  mutate until sync drains it). The honest "unsynced work" signal. */
    fun pendingCommitIds(): List<String> =
        strings(command("pendingCommitIds", JsonValue.Obj(emptyMap()))["ids"], "commit ids")

    /** Atomically read rows, coverage, and the local revision. */
    fun querySnapshot(sql: String, params: List<JsonValue> = emptyList(), coverage: List<JsonValue> = emptyList()): JsonValue =
        command("querySnapshot", JsonValue.obj("sql" to JsonValue.of(sql), "params" to JsonValue.arr(params), "coverage" to JsonValue.arr(coverage)))

    /** One read for outbox count, upgrade state, lease, schema floor, and sync-needed state. */
    fun statusSnapshot(): JsonValue = command("statusSnapshot", JsonValue.Obj(emptyMap()))

    /** The version 2 privacy-safe diagnostics snapshot (SPEC §7.6). */
    fun diagnosticsSnapshot(): JsonValue = command("diagnosticsSnapshot", JsonValue.Obj(emptyMap()))

    /** One commit's delivery status (SPEC §7.5): `pending`, `known` with its outcome, or `unknown`. */
    fun commitDelivery(clientCommitId: String): JsonValue =
        command("commitDelivery", JsonValue.obj("clientCommitId" to JsonValue.of(clientCommitId)))

    fun commitOutcomes(query: JsonValue = JsonValue.Obj(emptyMap())): List<JsonValue> =
        command("commitOutcomes", JsonValue.obj("query" to query))["outcomes"]?.array
            ?: throw SyncularException("client.invalid_host_response", "commit outcomes missing")

    fun resolveCommitOutcome(input: JsonValue): JsonValue =
        command("resolveCommitOutcome", JsonValue.obj("input" to input))["outcome"]
            ?: throw SyncularException("client.invalid_host_response", "resolved commit outcome missing")

    fun rejections(): List<JsonValue> =
        command("rejections", JsonValue.Obj(emptyMap()))["rejections"]?.array
            ?: throw SyncularException("client.invalid_host_response", "rejections missing")

    /** Current conflicts (§6). */
    fun conflicts(): List<JsonValue> =
        command("conflicts", JsonValue.Obj(emptyMap()))["conflicts"]?.array ?: emptyList()

    /** Presence peers for a scope key (§8.6). */
    fun presence(scopeKey: String): List<JsonValue> =
        command("presence", JsonValue.obj("scopeKey" to JsonValue.of(scopeKey)))["peers"]?.array ?: emptyList()

    /** Publish (or clear, with null) a presence doc for a scope key. */
    fun setPresence(scopeKey: String, doc: JsonValue?) {
        command(
            "setPresence",
            JsonValue.obj("scopeKey" to JsonValue.of(scopeKey), "doc" to (doc ?: JsonValue.Null)),
        )
    }

    /** Open the realtime socket (needs native-transport). */
    fun connectRealtime() { command("connectRealtime", JsonValue.Obj(emptyMap())) }

    /** Close the realtime socket. */
    fun disconnectRealtime() { command("disconnectRealtime", JsonValue.Obj(emptyMap())) }

    // -- Lifecycle (owned by the wrapper) --------------------------------------

    /**
     * Pause background activity — stop the event poll loop and disconnect the
     * realtime socket. Call from an Android `onStop()` / a connectivity-lost
     * handler. The database and offline outbox are intact; mutations still
     * queue. [resume] restarts the loop and socket. Honest scope: the core has
     * no single "stop everything" command, so pause = stop-poll + disconnect.
     */
    fun pause() {
        stopPollLoop()
        runCatching { disconnectRealtime() } // lean/offline core has no socket
    }

    /** Resume after [pause] — reconnect realtime (if present) and restart poll. */
    fun resume() {
        runCatching { connectRealtime() }
        startPollLoop()
    }

    /** Close the core and release its resources. Commands throw `client.closed` after. */
    override fun close() {
        val closing = synchronized(handleLock) {
            if (handle == MemorySegment.NULL) return
            val current = handle
            handle = MemorySegment.NULL
            eventLoop = null
            pollExecutor.shutdown()
            SyncularFfi.clientBeginClose(current)
            current
        }
        // Drain calls that captured the handle before close. Listeners execute
        // outside the poll lock and can close from the poll thread.
        synchronized(eventPollLock) {}
        synchronized(headerPollLock) {}
        synchronized(commandLock) {
            SyncularFfi.clientClose(closing)
        }
    }

    // -- Event poll loop -------------------------------------------------------

    private fun startPollLoop() {
        synchronized(handleLock) {
            if (handle == MemorySegment.NULL || eventLoop != null) return
            val loop = Any()
            eventLoop = loop
            pollExecutor.execute { runPollLoop(loop) }
        }
    }

    private fun stopPollLoop() {
        synchronized(handleLock) { eventLoop = null }
        synchronized(eventPollLock) {}
    }

    private fun runPollLoop(loop: Any) {
        while (true) {
            val eventJson = synchronized(eventPollLock) {
                val current = synchronized(handleLock) {
                    if (eventLoop !== loop) return
                    handle
                }
                // Bound the wait so pause can stop the loop without closing the client.
                SyncularFfi.clientPollEvent(current, 200)
            } ?: continue
            try {
                handleEvent(eventJson)
            } catch (error: SyncularException) {
                if (error.code == "client.closed" && synchronized(handleLock) { handle == MemorySegment.NULL }) return
                throw error
            }
        }
    }

    /** Answer a `realtime-wake` with `drainRealtime` through [command]; deliver any other event to the listener. */
    internal fun handleEvent(eventJson: String) {
        val value = runCatching { JsonValue.parse(eventJson) }.getOrNull() ?: return
        val type = value["type"]?.string ?: return
        if (type == "realtime-wake") {
            command("drainRealtime", JsonValue.Obj(emptyMap()))
        } else {
            listener?.onEvent(SyncularEvent(type, value))
        }
    }

    // -- Header channel --------------------------------------------------------

    private fun runHeaderLoop() {
        while (true) {
            val request = synchronized(headerPollLock) {
                val current = synchronized(handleLock) { handle }
                if (current == MemorySegment.NULL) return
                SyncularFfi.clientPollHeaders(current, -1)
            } ?: return
            answerHeaders(request)
        }
    }

    /** Call the header source for one
     *  `{"requestId":n,"rejected":...,"clientId":...,"round":...,"target":...}` request
     *  on its own thread, so the loop keeps polling while the source runs, and
     *  provide its result. A request missing `clientId` or `target` receives
     *  a causeless refusal. */
    internal fun answerHeaders(requestJson: String) {
        val request = runCatching { JsonValue.parse(requestJson) }.getOrNull() ?: return
        val requestId = request["requestId"]?.number?.toLong() ?: return
        val rejected = request["rejected"]?.obj?.mapValues { it.value.string ?: "" }
        val clientId = request["clientId"]?.string
        val target = request["target"]?.string
        if (clientId == null || target == null) return provideHeaders(requestId, JsonValue.Null)
        val context = SyncularHeaderContext(clientId, request["round"]?.number?.toLong(), target)
        Thread({
            val answer = try {
                headerSource?.headers(rejected, context)
                    ?.let { headers -> JsonValue.Obj(headers.mapValues { JsonValue.of(it.value) }) }
                    ?: JsonValue.Null
            } catch (refusal: SyncularHeaderRefusal) {
                refusal.causeCode?.let { code ->
                    JsonValue.obj("refused" to JsonValue.obj("cause" to JsonValue.of(code)))
                } ?: JsonValue.Null
            } catch (_: Throwable) {
                JsonValue.Null
            }
            provideHeaders(requestId, answer)
        }, "syncular-header-source").apply { isDaemon = true }.start()
    }

    /** Hands the header answer to the core while the client is open. */
    internal var provideHeaders: (Long, JsonValue) -> Unit = { requestId, answer ->
        synchronized(handleLock) {
            if (handle != MemorySegment.NULL) SyncularFfi.clientProvideHeaders(handle, requestId, answer.encode())
        }
    }
}
