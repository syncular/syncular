# Client-side encryption

Use client-side encryption when a column holds data the server must never read, such as a private note, a medical field, or an API token. Syncular encrypts the column on the device before the value leaves and decrypts it on the device after it arrives. The server stores and serves ciphertext and never holds a key. This page is for developers who own the key lifecycle, because a lost key makes the data unrecoverable.

::meta{for="App developers protecting columns from the server" time="15 minutes" first="concepts-scopes" spec="5.11"}

:::terms
- **Encrypted column**: A column listed in `encryptedColumns` in `syncular.json`. Its wire and stored type is `bytes`; its declared type stays what your app reads.
- **Envelope**: The self-describing ciphertext blob an encrypted value becomes on the wire.
- **Key id**: The name of the key that sealed an envelope. It travels inside the envelope.
- **Keyring**: The keys a client holds, by key id.
- **Sidecar table**: A separate synced table that holds an optional protected value under its own scope variable, key, and unit.
:::

:::figure{title="Plaintext on devices, ciphertext on the server" note="Encryption applies at the wire boundary" ticks}
<div class="d-row">
<div class="d-box">
<p class="d-label">Device A</p>
<div class="node ok"><span class="t">Local SQLite</span>body = "hi"<br>queries and indexes see plaintext</div>
</div>
<span class="d-arrow"></span>
<div class="d-box">
<p class="d-label">Server</p>
<div class="node bad"><span class="t">Stored and served</span>body = ████<br>no key reaches here</div>
</div>
<span class="d-arrow"></span>
<div class="d-box">
<p class="d-label">Device B</p>
<div class="node ok"><span class="t">Local SQLite</span>body = "hi"<br>queries and indexes see plaintext</div>
</div>
</div>

::caption[The client encrypts when the outbox encodes a commit and decrypts when a commit or segment applies. An encrypted `amount` column is a real integer locally and an encrypted `body` is a real string. Generated types show the declared type; the envelope is invisible above the wire boundary.]
:::

## How it works

The local database always holds plaintext, so local queries, [named queries](/tooling-queries/), and indexes keep working over real values. The client encrypts a column when the outbox encodes a commit for sending and decrypts it when a commit or a bootstrap segment applies. Decryption happens at the whole-row boundary: a row applies only if the client can decrypt every non-`NULL` encrypted value in it.

### The envelope

Each encrypted value is a self-describing blob, byte-exact across the TypeScript and Rust cores and pinned by golden vectors in `spec/vectors/crypto/`:

```text
0x01 │ keyIdLen(u8) │ keyId(utf8) │ nonce(12) │ AES-256-GCM(ciphertext + tag)
```

Each encryption uses AES-256-GCM with a fresh random 96-bit nonce. A `NULL` value stays `NULL` on the wire, because the null bitmap already hides it, and it needs no key.

### What the server can see

With an encrypted column, the server:

- cannot read the plaintext;
- can see the value's length, because ciphertext reveals it (pad before encrypting if length is sensitive);
- can see which rows change and when, because row ids, scopes, versions, and timestamps are plaintext by design;
- sees ciphertext in a [write validator](/concepts-conflicts/), so a validator cannot assert on an encrypted column and business rules over encrypted data run on the client before the write;
- serves an encrypted table only on the rows lane. The server excludes encrypted tables from sqlite-image bootstrap eligibility automatically, because an image copies rows wholesale with no per-row decrypt pass.

A value one core encrypts, the other decrypts with the same key, and a key wrapped by the Rust core unwraps in the TypeScript core, in both directions. Committed vectors and cross-core conformance scenarios pin this.

## Set it up

:::::steps
::::step{title="Mark the columns" time="2 min"}
The column stays an ordinary SQL column in your migration. List it in `syncular.json`:

```jsonc title="syncular.json"
{
  "tables": [
    {
      "name": "patient_notes",
      "scopes": ["clinic:{clinic_id}"],
      "encryptedColumns": ["body", "amount"]
    }
  ]
}
```

Four kinds of column cannot be encrypted, and codegen refuses to build if you list one:

- a scope column, because the server extracts scopes from it;
- a `crdt` column, because the server merges its bytes ([CRDT columns](/concepts-crdt/));
- the primary key, because it renders the row's server-side id;
- a column of any `CREATE INDEX`, unique or not, because the server would index ciphertext under a random nonce: a `UNIQUE` index there never fires while clients enforce it on plaintext (`typegen.encrypted_index_column`).

An unknown column name also fails generation.

::checkpoint[`syncular generate` succeeds, and the generated `PatientNotesRow.body` is still typed `string`.]
::::
::::step{title="Supply the keys" time="5 min"}
Pass an `encryption` config when you create the client. Each SDK takes the same key material in the form its host allows; [Supplying keys](#supplying-keys) explains the options.

:::tabs
```ts sdk=web title="src/sync.ts"
const web = await createSyncClientHandle({
  // …worker, database, schema, endpoints…
  encryption: {
    keys: { 'patient_notes': tableKey }, // 32 bytes each
    keyIdColumns: { patient_notes: 'encryption_key_id' }, // optional
  },
});
```
```ts sdk=tauri title="src/sync.ts"
const client = await createTauriSyncClient({
  schema,
  encryption: {
    keys: { 'patient_notes': tableKey },
    keyIdColumns: { patient_notes: 'encryption_key_id' },
  },
});
```
```ts sdk=react-native title="src/sync.ts"
const client = await createNativeSyncClient({
  schema,
  encryption: {
    keys: { 'patient_notes': tableKey },
    keyIdColumns: { patient_notes: 'encryption_key_id' },
  },
});
```
```rust sdk=rust title="src/sync.rs"
use syncular_client::values::EncryptionConfig;

let mut encryption = EncryptionConfig::default();
encryption.keys.insert("patient_notes".into(), table_key.to_vec());
encryption.key_id_columns
    .insert("patient_notes".into(), "encryption_key_id".into());
client.set_encryption(encryption);
```
:::

The Tauri plugin, the FFI crate, and the Rust client need the `e2ee` cargo feature. The Swift, Kotlin, and Flutter wrappers expose no `encryption` option.

::checkpoint[A write to `patient_notes` completes with no `client.encrypt_failed`.]
::::
::::step{title="Confirm the server sees ciphertext" time="2 min"}
Write a row from one client, then read the stored value through a server-side query or your storage backend. The column holds the envelope bytes starting with `0x01`. Read the row on a second client with the same keyring and see the plaintext.

::checkpoint[The server stores bytes beginning with `0x01`, and the second client reads the original value.]
::::
:::::

## Encryption keys

Client-side encryption never sends a key to the server, so the application owns the key lifecycle: supplying keys to each client, handing them to new members, rotating them, and revoking them on a device.

### Supplying keys

Every client host takes the same keyring: `keys` maps a key id to its 32-byte key, and the optional `keyIdColumns` maps a table to a plaintext string column that holds the active key id for each row. Without `keyIdColumns` a table uses one key, whose id is the table name. A direct `SyncClient`, a worker handle, Tauri and React Native take the same object; the client core validates it when the client is created and fails with `sync.invalid_request` and the details `{ keyId }` when a key is not 32 bytes. The example in step 2 uses it; keep old keys in the ring while old envelopes remain.

```ts title="src/sync.ts"
import { SyncClient } from '@syncular/client';

const client = new SyncClient({
  // …database, schema, transport…
  encryption: {
    keys: {
      'key-2026-07': activeKey, // 32 bytes
      'key-2026-06': previousKey, // retained while old envelopes remain
    },
    keyIdColumns: { patient_notes: 'encryption_key_id' },
  },
});
```

The key id travels inside the envelope, so rotation and per-scope keys need no schema change. On decrypt, the client reads the key id from the envelope and asks the keyring for it. A row under a key id the keyring does not hold lands sealed ([Rows under a key the device lacks](#rows-under-a-key-the-device-lacks)). A wrong key, a corrupt envelope, or a decrypted `blob_ref` that violates the canonical format fails the round with `client.decrypt_failed`, which is local to the client and not retryable. The code reaches the rejected `sync()` call, the failed progress snapshot and `lastRound.errorCode` in diagnostics, on a worker handle as on a direct client. Install the key, or keep the table out of that client's units ([A protected value shares a row with shared data](#a-protected-value-shares-a-row-with-shared-data)).

`keyIdColumns.patient_notes` must name a non-encrypted string column. Its value selects the write key for each row; the envelope's own key id still selects the correct key when decrypting older data. A `patch` that omits the key-id column resolves it from the stored local row, and a `patch` that writes no encrypted column needs no key. An encode-time selection failure surfaces as `client.encrypt_failed`, a durable per-commit rejection that never aborts the round. The client encodes only the commits a round pushes under its transport gate, so a commit that `pull` or a `through` boundary holds stays pending until a round sends it, and its key can arrive in the meantime. Raw keys install inside the client, worker or native core and never reach the server.

When authentication or a signed revocation must run first, create the client with `securityPreflight: true` instead of `encryption`, apply the exact [authorized local purge](/concepts-local-data-purge/#race-free-security-bootstrap), then install the accepted keyring with `activateSecurity({ encryption })`. Protected work fails with `client.security_preflight_required` until activation. Use `beginSecurityPreflight()` for live key removal.

### Adding a key while the client runs

A key that arrives after activation, such as a grant a member receives while editing, goes through `addEncryptionKeys`. It takes the same `keys` object, extends the active keyring, and reveals the rows sealed under the new keys in the same step, publishing one change per table. Reads, live queries, units, realtime and pending writes keep running; the client stays `active`.

```ts title="src/keys.ts"
await client.addEncryptionKeys({ 'key-2026-08': grantedKey });
```

The call only adds. A key id the keyring holds with the same bytes is a no-op; one it holds with different bytes, or a key that is not 32 bytes, fails the whole call with `sync.invalid_request` and the details `{ keyId }`, and no key of that call is installed. Replacing or removing a key still goes through `beginSecurityPreflight()` and `activateSecurity({ encryption })`. During preflight the call fails with `client.security_preflight_required`, and on a closed client with `client.closed`. A preflight that begins after the call releases the whole keyring, the added keys included. On a worker handle the leader runs the call for every tab; on Tauri and React Native the native core runs it in order with its other commands.

### Rows under a key the device lacks

A table that selects its key per row (`keyIdColumns`) can hold rows under keys a device never receives: imported rows, rotated rows, another practice's rows in a shared unit. A delivered row with an envelope under a key the keyring does not hold lands sealed: every encrypted column is NULL, the other columns hold their values, and the round goes on. The reserved column `_sync_sealed_key` holds the missing key id; read it with an alias, because `SELECT *` strips it like `_sync_version`:

```sql
SELECT id, name, _sync_sealed_key AS sealed_key FROM patients
```

Typegen types `sealedKey` as a nullable string. Filter with `WHERE _sync_sealed_key IS NULL` to list only readable rows. Only a table with an encrypted column has the marker; a query that names it on another table fails with `typegen.sealed_key_unencrypted`, and a result column whose name starts with `_sync_` fails with `typegen.reserved_result_column`. Generated row and query result types make every encrypted column nullable, including one declared `NOT NULL`, because a sealed row holds NULL there. Insert and update shapes keep the declared nullability.

A sealed row is read-only. `mutate`, `patch` and delete of it fail at once with `client.encryption_key_missing`, because a write would send NULL over ciphertext the device cannot see. A write queued before the row arrived sealed stays pending: the row stays sealed, shows that write's plain columns, and keeps its encrypted columns NULL until the key arrives. The client keeps the row's envelopes locally. When `activateSecurity()` installs a keyring that holds the key, or `addEncryptionKeys()` adds it, the client decrypts the row, clears `_sync_sealed_key` and publishes the change. A wrong key or a corrupt envelope still fails the round with `client.decrypt_failed`.

The TypeScript client stores new sealed envelopes as base64 in local SQLite.
The client can still reveal envelopes stored as byte arrays in existing replicas.

Render a NULL encrypted column of a sealed row as locked, never as empty: NULL there means the value is unknown on this device.

### What a write sends

A mutation sends the columns it presents. A `patch` carries the primary key plus the columns you set, and only those columns are encrypted and replaced on the server. An encrypted column that a patch omits stays byte-identical on the server, so ciphertext and nonce are never reused, and an immutable value inside a mutable row survives without a resend.

The presence set is the intent, and the server sees only encrypted values for the columns that are present. It cannot tell an omitted encrypted column from an unchanged one. A client that must not rewrite an encrypted value omits it from the patch.

### Sharing a key with a new member

Handing a symmetric key to a new member uses X25519 sealed-box key wrapping, in `@syncular/crypto` (TypeScript) and `ssp2::wrap` (Rust). These utilities sit outside the sync wire protocol; key distribution travels over your own channel or a synced table. Wrap and unwrap reject an all-zero X25519 shared secret. Unwrap requires a 32-byte recipient private key and a 32-byte authenticated key.

```ts title="src/keys.ts"
import { generateKeyPair, wrapKey, unwrapKey } from '@syncular/crypto';

// Each member has an X25519 keypair and publishes the public half.
const alice = await generateKeyPair();

// Anyone with Alice's public key can wrap the table key to her.
const wrapped = await wrapKey(myTableKey, alice.publicKey);

// Only Alice unwraps it with her private key.
const tableKey = await unwrapKey(wrapped, alice.privateKey);
```

Keep the wrapped keys in a synced table. The column holds ciphertext already, so the table lists no `encryptedColumns`:

```sql title="migrations/002_key_grants.sql"
CREATE TABLE key_grants (
  id           TEXT PRIMARY KEY,   -- e.g. "patient-notes/alice"
  clinic_id    TEXT NOT NULL,      -- scope
  recipient    TEXT NOT NULL,      -- member id
  wrapped_key  BLOB NOT NULL       -- wrapKey(tableKey, recipientPublicKey)
);
```

To grant access, one member wraps the table key to the newcomer's public key and writes a `key_grants` row, which syncs like any other row. The newcomer reads the grant, calls `unwrapKey` with their private key, and installs the recovered key with `addEncryptionKeys`. The server stores only the wrapped bytes.

### Revoking a key on one device

Revocation is an application authority workflow; the sync protocol cannot infer it from ciphertext. After the application validates a server-authoritative revocation directive, it removes the affected rows with `purgeLocalData()`, using a plaintext routing column such as `encryption_key_id` as the selector, and then removes the raw key from the OS secure store. Delete the key only after the SQLite cleanup succeeds; otherwise the app may be unable to inspect or clean its remaining protected data. [Authorized local purge](/concepts-local-data-purge/) covers the workflow, the selector rules, and the atomicity guarantees.

`purgeLocalData()` does not authenticate the directive or revoke server access, and a powered-off device stays unconfirmed and may still hold its data.

## Known limitations

Each limitation below comes from the whole-row decrypt boundary or from the receiver-side manifest. Match your symptom to the entry.

| Symptom | Cause | Fix |
|---|---|---|
| A client without the key cannot apply any column of a row | A non-`NULL` protected value shares a row with shared data | [Move the protected value to a sidecar table](#a-protected-value-shares-a-row-with-shared-data) |
| A no-key client cannot tell whether a protected value exists | The presence marker sits inside the encrypted row | [Put the marker on the plaintext primary](#a-no-key-client-needs-a-presence-signal) |
| The sync round aborts and unrelated frames starve | A no-key client registered a unit that covers the sidecar | [Register sidecar units only on keyholders](#a-no-key-client-holds-a-sidecar-unit) |
| Codegen printed no warning for a mixed table | No diagnostic exists for the mixed shape | [Choose the shape in the schema](#codegen-gives-no-warning) |
| Garbled or failing values on one peer only | Peers disagree on `encryptedColumns` | [Align the manifest](#peers-disagree-on-encryptedcolumns) |

### A protected value shares a row with shared data

A non-`NULL` protected value in a row that also holds shared operational data blocks a client without the key: that client cannot apply any column of the row, and the failed apply aborts the rest of the sync round, even though the client is authorized for the shared columns.

Keep the shared row key-free and move the protected value into a sidecar table. The sidecar holds the value under its own `encryptedColumns` entry and its own scope variable, keyed by the primary row id. A unit covers every table that declares all of its variables, so the sidecar's own variable keeps it out of the units that fill the primary table. It resolves its key by the normal selection: the per-table default (key id equals the table name) is enough, and `keyIdColumns` selects per-scope keys or rotation.

```jsonc title="syncular.json"
{
  "tables": [
    {
      "name": "records",
      "scopes": ["project:{project_id}"]
    },
    {
      "name": "record_details",
      "scopes": ["detail:{detail_scope}"],
      "encryptedColumns": ["value"]
    }
  ]
}
```

`records` is the plaintext primary and lists no `encryptedColumns`. `record_details` is the sidecar. A client without the sidecar key registers `{ project_id }` units, which cover `records` and not `record_details`, and reads every primary column; the server never delivers the protected value to it.

### A no-key client needs a presence signal

A presence marker inside the encrypted sidecar row cannot serve a no-key client, because apply decrypts at the whole-row boundary and the attempt aborts the sync round. Markers inside the encrypted row remain valid for keyholders.

Put a signal for no-key clients in the plaintext primary or in another plaintext shape the client may already read. Publishing that a protected value exists is itself a disclosure, so do it only where the primary shape's authorization already covers it.

| State | What a no-key client sees |
|---|---|
| Disclosure authorized, no value recorded | The primary row's plaintext marker says so |
| Disclosure authorized, value recorded | The primary row's plaintext marker says a protected value exists; the value is not delivered |
| Disclosure not authorized | `unknown`, with no claim either way |

### A no-key client holds a sidecar unit

A client without the sidecar key holds every sidecar row sealed, its encrypted columns NULL ([Rows under a key the device lacks](#rows-under-a-key-the-device-lacks)), and downloads them for nothing. Register units on the sidecar's scope variable only on clients that hold the sidecar key.

### Codegen gives no warning

Codegen has no diagnostic for an encrypted column that shares a row with plaintext operational data. A correct encrypted table necessarily mixes a plaintext primary key, plaintext scope columns, and a plaintext key selector with the protected payload, so a heuristic over the mixed shape would warn on every correct design. Choose the sidecar shape when you write the schema.

### Peers disagree on `encryptedColumns`

The receiver's own manifest gates decrypt-on-apply, and the wire carries no envelope marker. If two peers disagree about a column's `encryptedColumns` entry, the receiver that does not mark the column encrypted decodes the envelope as its local type. A receiver whose local column is not `bytes` may fail to decode the envelope or decode it incorrectly, depending on the type; a `bytes` receiver stores the envelope as raw bytes. Nothing detects this today, so every peer must agree on the manifest before it exchanges encrypted data.
