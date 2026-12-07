use super::encryption::SECURITY_PREFLIGHT_REQUIRED_CODE;
use super::local_data::MAX_JS_SAFE_INTEGER;
use super::snapshots::query_connection;
use super::storage::{base_table, quote_ident};
use super::storage::{meta_get, LOCAL_REVISION_KEY};
use super::windows::{entry_coverage, load_units};
use super::SyncClient;
use crate::api::{
    AuthorityCoverageState, AuthorityIntent, AuthorityQuery, AuthorityQueryResult,
    AuthorityReadResult, ClientError, QueryReadFailure, UnitScopes, WindowBase,
};
use crate::schema::ClientSchema;
use crate::values::bytes_to_hex;
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use serde_json::{json, Map, Value};
use ssp2::segment::ColumnType;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// `client.authority_read_forbidden` with static text; `details` carries the
/// query, the reason and, where one applies, the table and column (§5.11).
fn authority_forbidden(details: Option<Value>) -> ClientError {
    ClientError {
        code: "client.authority_read_forbidden".to_owned(),
        message: "authority read denied".to_owned(),
        details,
        retryable: false,
    }
}

/// `sync.local_corrupt` for missing or invalid authority read evidence.
fn authority_corrupt() -> ClientError {
    ClientError {
        code: "sync.local_corrupt".to_owned(),
        message: "authority revision or base evidence is missing or invalid".to_owned(),
        details: None,
        retryable: false,
    }
}

/// A storage failure of an authority read: a value that does not convert is
/// corrupt evidence; every other failure keeps its storage classification.
fn authority_stored(error: rusqlite::Error) -> ClientError {
    match error {
        rusqlite::Error::Utf8Error(..)
        | rusqlite::Error::InvalidColumnType(..)
        | rusqlite::Error::FromSqlConversionFailure(..)
        | rusqlite::Error::IntegralValueOutOfRange(..) => authority_corrupt(),
        other => ClientError::from(QueryReadFailure::from(other)),
    }
}

fn authority_refusal(
    query: &str,
    reason: &str,
    table: Option<&str>,
    column: Option<&str>,
) -> ClientError {
    let mut details = json!({ "query": query, "reason": reason });
    if let Some(table) = table {
        details["table"] = Value::from(table);
    }
    if let Some(column) = column {
        details["column"] = Value::from(column);
    }
    authority_forbidden(Some(details))
}

/// §5.11 creation check of every declared authority query against `schema`.
/// A refusal is `client.authority_read_forbidden` with the details
/// `{ query, reason, table?, column? }`.
pub fn validate_authority_reads(
    schema: &ClientSchema,
    queries: &[AuthorityQuery],
) -> Result<(), ClientError> {
    let mut names = BTreeSet::new();
    for query in queries {
        let refuse = |reason: &str, table: Option<&str>, column: Option<&str>| {
            authority_refusal(&query.name, reason, table, column)
        };
        let declared = |param: &String| query.params.iter().any(|held| &held.name == param);
        if !names.insert(query.name.as_str()) {
            return Err(refuse("shape", None, None));
        }
        if !query.params.iter().all(|param| {
            matches!(
                param.ty.as_str(),
                "string" | "integer" | "float" | "boolean" | "json"
            )
        }) {
            return Err(refuse("param", None, None));
        }
        let mut quoted = false;
        let holes = query
            .sql
            .chars()
            .filter(|c| {
                if *c == '\'' {
                    quoted = !quoted;
                }
                !quoted && *c == '?'
            })
            .count();
        if !query.bind.iter().all(declared) || holes != query.bind.len() {
            return Err(refuse("shape", None, None));
        }
        for entry in &query.coverage {
            let well_formed = schema.table(&entry.table).is_some_and(|table| {
                table.scope_column(&entry.variable).is_some()
                    && entry.fixed_scopes.iter().all(|(variable, param)| {
                        table.scope_column(variable).is_some() && declared(param)
                    })
                    && entry.units.iter().all(declared)
            });
            if !well_formed {
                return Err(refuse("shape", Some(entry.table.as_str()), None));
            }
        }
        for (name, columns) in &query.reads {
            let table = schema
                .table(name)
                .filter(|_| !name.starts_with("_syncular_"))
                .ok_or_else(|| refuse("column", Some(name.as_str()), None))?;
            for column in columns {
                if column == "_sync_version"
                    || (column == "_sync_sealed_key" && table.has_encrypted_columns())
                {
                    continue;
                }
                // `ty` is the local type: an encrypted column's declared type.
                let readable = !column.starts_with("_sync")
                    && table.columns.iter().any(|held| {
                        &held.name == column
                            && matches!(
                                held.ty,
                                ColumnType::String
                                    | ColumnType::Integer
                                    | ColumnType::Float
                                    | ColumnType::Boolean
                                    | ColumnType::Json
                                    | ColumnType::Bytes
                            )
                    });
                if !readable {
                    return Err(refuse("column", Some(name.as_str()), Some(column.as_str())));
                }
            }
        }
    }
    Ok(())
}

/// §5.11 native ceiling: prepare the authored statement of `query` on `conn`
/// under the SQLite authorizer and return its read set, table to columns. An
/// empty column is a read of the table without a column (`count(*)`). Any
/// action other than SELECT, READ, or a deterministic core function refuses
/// with reason `ceiling`; a statement that does not prepare refuses with
/// reason `shape`. The authorizer sees the authored statement only, never
/// the accepted-base shadows `authority_read` adds.
pub fn authority_read_set(
    conn: &mut Connection,
    query: &AuthorityQuery,
) -> Result<BTreeMap<String, BTreeSet<String>>, ClientError> {
    const DETERMINISTIC: &[&str] = &[
        "abs",
        "avg",
        "char",
        "coalesce",
        "concat",
        "concat_ws",
        "count",
        "format",
        "glob",
        "group_concat",
        "hex",
        "if",
        "ifnull",
        "iif",
        "instr",
        "json",
        "json_array",
        "json_array_length",
        "json_extract",
        "json_group_array",
        "json_group_object",
        "json_object",
        "json_quote",
        "json_type",
        "json_valid",
        "length",
        "like",
        "likelihood",
        "likely",
        "lower",
        "ltrim",
        "max",
        "min",
        "nullif",
        "octet_length",
        "printf",
        "quote",
        "replace",
        "round",
        "rtrim",
        "sign",
        "string_agg",
        "substr",
        "substring",
        "sum",
        "total",
        "trim",
        "typeof",
        "unhex",
        "unicode",
        "unlikely",
        "upper",
        "->",
        "->>",
    ];
    let reads = Arc::new(std::sync::Mutex::new(
        BTreeMap::<String, BTreeSet<String>>::new(),
    ));
    let refused = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (seen, denied) = (Arc::clone(&reads), Arc::clone(&refused));
    let sqlite = |error: rusqlite::Error| ClientError::from(QueryReadFailure::from(error));
    conn.authorizer(Some(
        move |context: rusqlite::hooks::AuthContext<'_>| match context.action {
            rusqlite::hooks::AuthAction::Select => rusqlite::hooks::Authorization::Allow,
            rusqlite::hooks::AuthAction::Read {
                table_name,
                column_name,
            } => {
                // The Rust mirror stores the public `_sync_version` as
                // `_syncular_version` (query_guard lowers it).
                let column = if column_name == "_syncular_version" {
                    "_sync_version"
                } else {
                    column_name
                };
                seen.lock()
                    .expect("authority read set lock")
                    .entry(table_name.to_owned())
                    .or_default()
                    .insert(column.to_owned());
                rusqlite::hooks::Authorization::Allow
            }
            rusqlite::hooks::AuthAction::Function { function_name }
                if DETERMINISTIC
                    .iter()
                    .any(|name| name.eq_ignore_ascii_case(function_name)) =>
            {
                rusqlite::hooks::Authorization::Allow
            }
            _ => {
                denied.store(true, std::sync::atomic::Ordering::Relaxed);
                rusqlite::hooks::Authorization::Deny
            }
        },
    ))
    .map_err(sqlite)?;
    let prepared = crate::query_guard::prepare_read_only(
        conn,
        &crate::query_guard::lower_public_query_sql(&query.sql),
    )
    .map(drop);
    conn.authorizer(None::<fn(rusqlite::hooks::AuthContext<'_>) -> rusqlite::hooks::Authorization>)
        .map_err(sqlite)?;
    if refused.load(std::sync::atomic::Ordering::Relaxed) {
        return Err(authority_refusal(&query.name, "ceiling", None, None));
    }
    if prepared.is_err() {
        return Err(authority_refusal(&query.name, "shape", None, None));
    }
    let mut set = reads.lock().expect("authority read set lock");
    Ok(std::mem::take(&mut *set))
}

impl SyncClient {
    /// §5.11 native ceiling: refuse a declared authority query whose authored
    /// statement reads a table or column outside `ceiling` (table to permitted
    /// columns) or performs an action other than SELECT, READ, or a
    /// deterministic core function. The refusal is
    /// `client.authority_read_forbidden` with `{ query, reason: "ceiling",
    /// table, column }`.
    pub fn check_authority_ceiling(
        &mut self,
        ceiling: &BTreeMap<String, Vec<String>>,
    ) -> Result<(), ClientError> {
        for query in &self.limits.authority_reads {
            for (table, columns) in authority_read_set(&mut self.conn, query)? {
                let Some(allowed) = ceiling.get(&table) else {
                    return Err(authority_refusal(
                        &query.name,
                        "ceiling",
                        Some(table.as_str()),
                        None,
                    ));
                };
                if let Some(column) = columns
                    .iter()
                    .find(|column| !column.is_empty() && !allowed.contains(column))
                {
                    return Err(authority_refusal(
                        &query.name,
                        "ceiling",
                        Some(table.as_str()),
                        Some(column.as_str()),
                    ));
                }
            }
        }
        Ok(())
    }

    /// §5.11: run declared authority queries over the accepted base in one
    /// SQLite read transaction. Each request is a query name and its params
    /// keyed by param name; each result carries its rows, its coverage per
    /// table and unit, whether every entry is complete, and every row of a
    /// read table with intent. A query reading an encrypted, `bytes` or
    /// `_sync_sealed_key` column fails with
    /// `client.security_preflight_required` while a preflight is pending.
    pub fn authority_read(
        &self,
        requests: &[(String, Map<String, Value>)],
    ) -> Result<AuthorityReadResult, ClientError> {
        if self.limits.authority_reads.is_empty() {
            return Err(authority_forbidden(None));
        }
        // Every request resolves and types its params before the read opens.
        let mut prepared = Vec::with_capacity(requests.len());
        for (name, params) in requests {
            let query = self
                .limits
                .authority_reads
                .iter()
                .find(|query| &query.name == name)
                .ok_or_else(|| ClientError {
                    code: "client.authority_query_unknown".to_owned(),
                    message: "authority query is not declared".to_owned(),
                    details: Some(json!({ "query": name })),
                    retryable: false,
                })?;
            let invalid = |param: &str| ClientError {
                code: "sync.invalid_request".to_owned(),
                message: "authority query parameter is missing, extra or mistyped".to_owned(),
                details: Some(json!({ "query": name, "param": param })),
                retryable: false,
            };
            if let Some(extra) = params
                .keys()
                .find(|key| !query.params.iter().any(|param| &param.name == *key))
            {
                return Err(invalid(extra.as_str()));
            }
            let mut bound = BTreeMap::new();
            for param in &query.params {
                let value = params
                    .get(&param.name)
                    .ok_or_else(|| invalid(param.name.as_str()))?;
                let sql = match (param.ty.as_str(), value) {
                    (_, Value::Null) if param.nullable => Value::Null,
                    ("string", Value::String(_)) | ("float", Value::Number(_)) => value.clone(),
                    ("integer", Value::Number(number))
                        if number
                            .as_i64()
                            .is_some_and(|n| n.unsigned_abs() <= MAX_JS_SAFE_INTEGER) =>
                    {
                        value.clone()
                    }
                    ("boolean", Value::Bool(flag)) => Value::from(i64::from(*flag)),
                    ("json", Value::String(text))
                        if serde_json::from_str::<Value>(text).is_ok() =>
                    {
                        value.clone()
                    }
                    _ => return Err(invalid(param.name.as_str())),
                };
                bound.insert(param.name.as_str(), sql);
            }
            // A coverage param names a unit value: a string or an integer.
            let scalar = |param: &str| match params.get(param) {
                Some(Value::String(text)) => Ok(text.clone()),
                Some(Value::Number(number))
                    if number
                        .as_i64()
                        .is_some_and(|n| n.unsigned_abs() <= MAX_JS_SAFE_INTEGER) =>
                {
                    Ok(number.to_string())
                }
                _ => Err(invalid(param)),
            };
            let mut coverage = Vec::new();
            for entry in &query.coverage {
                let base = WindowBase {
                    variable: entry.variable.clone(),
                    fixed_scopes: entry
                        .fixed_scopes
                        .iter()
                        .map(
                            |(variable, param)| -> Result<(String, String), ClientError> {
                                Ok((variable.clone(), scalar(param.as_str())?))
                            },
                        )
                        .collect::<Result<UnitScopes, ClientError>>()?,
                };
                for unit in &entry.units {
                    coverage.push((entry.table.as_str(), base.clone(), scalar(unit.as_str())?));
                }
            }
            prepared.push((query, bound, coverage));
        }
        self.conn
            .execute_batch("SAVEPOINT syncular_authority_read")
            .map_err(authority_stored)?;
        let result = (|| -> Result<AuthorityReadResult, ClientError> {
            let revision = meta_get(&self.conn, LOCAL_REVISION_KEY)
                .map_err(authority_stored)?
                .filter(|revision| {
                    revision
                        .parse::<u64>()
                        .is_ok_and(|parsed| &parsed.to_string() == revision)
                })
                .ok_or_else(authority_corrupt)?;
            if self.security_preflight {
                let protected = |(name, columns): (&String, &Vec<String>)| {
                    let table = self.schema.table(name).expect("validated authority table");
                    columns.iter().any(|column| {
                        column == "_sync_sealed_key"
                            || table.columns.iter().enumerate().any(|(index, held)| {
                                &held.name == column
                                    && (held.ty == ColumnType::Bytes
                                        || table.encrypted_columns.iter().any(|e| e.index == index))
                            })
                    })
                };
                if let Some((query, ..)) = prepared
                    .iter()
                    .find(|(query, ..)| query.reads.iter().any(protected))
                {
                    return Err(ClientError {
                        code: SECURITY_PREFLIGHT_REQUIRED_CODE.to_owned(),
                        message: "protected authority reads require activateSecurity".to_owned(),
                        details: Some(json!({ "query": query.name })),
                        retryable: false,
                    });
                }
            }
            let units = load_units(&self.conn).map_err(authority_stored)?;
            let mut results = Vec::with_capacity(prepared.len());
            for (query, bound, coverage) in &prepared {
                let (sql, mut params, intent) = self.authority_statement(query)?;
                params.extend(query.bind.iter().map(|name| bound[name.as_str()].clone()));
                let rows =
                    query_connection(&self.conn, &sql, &params).map_err(ClientError::from)?;
                let coverage = coverage
                    .iter()
                    .map(|(table, base, unit)| {
                        let mut json_base = json!({ "variable": base.variable });
                        if !base.fixed_scopes.is_empty() {
                            json_base["fixedScopes"] = json!(base.fixed_scopes);
                        }
                        AuthorityCoverageState {
                            table: (*table).to_owned(),
                            base: json_base,
                            unit: unit.clone(),
                            state: entry_coverage(
                                &units,
                                table,
                                self.schema.table(table),
                                base,
                                unit,
                            )
                            .0,
                        }
                    })
                    .collect::<Vec<_>>();
                results.push(AuthorityQueryResult {
                    query: query.name.clone(),
                    rows,
                    complete: coverage.iter().all(|entry| entry.state == "complete"),
                    coverage,
                    intent,
                });
            }
            Ok(AuthorityReadResult { revision, results })
        })();
        match result {
            Ok(read) => {
                self.conn
                    .execute_batch("RELEASE syncular_authority_read")
                    .map_err(authority_stored)?;
                Ok(read)
            }
            Err(error) => {
                self.conn
                    .execute_batch(
                        "ROLLBACK TO syncular_authority_read; RELEASE syncular_authority_read",
                    )
                    .map_err(authority_stored)?;
                Err(error)
            }
        }
    }

    /// §5.11: the statement `authority_read` runs for `query`, its shadow
    /// params, which precede the authored binds, and the intent rows of its
    /// read tables, sorted by table and row id. Every read table with
    /// intent reads its accepted base through a common table expression of
    /// the same name; the text is identical in the TypeScript core. The Rust
    /// mirror keeps the accepted base in `_syncular_base_<table>`: retained,
    /// acknowledged and pending intent replay only onto the visible table, so
    /// the base row of an intent id is the earliest accepted state.
    pub(super) fn authority_statement(
        &self,
        query: &AuthorityQuery,
    ) -> Result<(String, Vec<Value>, Vec<AuthorityIntent>), ClientError> {
        let mut shadows = Vec::new();
        let mut params = Vec::new();
        let mut intent = Vec::new();
        for (name, reads) in &query.reads {
            let table = self.schema.table(name).expect("validated authority table");
            // One kind per row by the base precedence: a retained entry, then
            // an acknowledged one, then pending outbox intent.
            let mut ids = Vec::new();
            let mut statement = self
                .conn
                .prepare_cached(
                    "SELECT id,min(k) FROM (\
                     SELECT json_extract(value,'$.table') AS tbl,json_extract(value,'$.rowId') AS id,2 AS k \
                     FROM _syncular_outbox,json_each(ops_json) \
                     UNION ALL SELECT json_extract(value,'$.table'),json_extract(value,'$.rowId'),0 \
                     FROM _syncular_failed_commits,json_each(operations_json) \
                     UNION ALL SELECT tbl,id,1 FROM _syncular_acked_rows) WHERE tbl=?1 GROUP BY id",
                )
                .map_err(authority_stored)?;
            let mut rows = statement.query([name]).map_err(authority_stored)?;
            while let Some(row) = rows.next().map_err(authority_stored)? {
                ids.push((
                    row.get::<_, String>(0).map_err(authority_stored)?,
                    row.get::<_, usize>(1).map_err(authority_stored)?,
                ));
            }
            if ids.is_empty() {
                continue;
            }
            ids.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            intent.extend(ids.iter().map(|(row_id, kind)| AuthorityIntent {
                table: name.clone(),
                row_id: row_id.clone(),
                kind: ["retained", "acknowledged", "pending"][*kind],
            }));
            let ids: Vec<String> = ids.into_iter().map(|(id, _)| id).collect();
            let columns: Vec<&str> =
                std::iter::once(table.primary_key.as_str())
                    .chain(reads.iter().map(String::as_str).filter(|column| {
                        *column != table.primary_key && *column != "_sync_version"
                    }))
                    .chain(std::iter::once("_sync_version"))
                    .collect();
            let physical = columns
                .iter()
                .map(|column| {
                    if *column == "_sync_version" {
                        "_syncular_version".to_owned()
                    } else {
                        quote_ident(column)
                    }
                })
                .collect::<Vec<_>>()
                .join(",");
            let key = quote_ident(&table.primary_key);
            let mut statement = self
                .conn
                .prepare(&format!(
                    "SELECT CAST({key} AS TEXT),{physical} FROM {} \
                     WHERE CAST({key} AS TEXT) IN (SELECT value FROM json_each(?1))",
                    base_table(name),
                ))
                .map_err(authority_stored)?;
            let mut rows = statement
                .query([serde_json::to_string(&ids).expect("intent ids serialize")])
                .map_err(authority_stored)?;
            let mut bases = Vec::new();
            while let Some(row) = rows.next().map_err(authority_stored)? {
                let id = row.get::<_, String>(0).map_err(authority_stored)?;
                let mut values = Vec::with_capacity(columns.len());
                for index in 1..=columns.len() {
                    values.push(match row.get_ref(index).map_err(authority_stored)? {
                        ValueRef::Null => Value::Null,
                        ValueRef::Integer(integer) => Value::from(integer),
                        ValueRef::Real(real) => serde_json::Number::from_f64(real)
                            .map(Value::Number)
                            .ok_or_else(authority_corrupt)?,
                        ValueRef::Text(text) => {
                            Value::from(std::str::from_utf8(text).map_err(|_| authority_corrupt())?)
                        }
                        ValueRef::Blob(blob) => json!({ "$bytes": bytes_to_hex(blob) }),
                    });
                }
                let version = values
                    .last()
                    .and_then(Value::as_i64)
                    .ok_or_else(authority_corrupt)?;
                if version >= 0 {
                    bases.push((id, Value::Array(values)));
                }
            }
            bases.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            let shadow = quote_ident(name);
            shadows.push(format!(
                "{shadow} AS (SELECT {} FROM main.{shadow} WHERE CAST({key} AS TEXT) NOT IN \
                 (SELECT value FROM json_each(?)) UNION ALL SELECT {} FROM json_each(?))",
                columns
                    .iter()
                    .map(|column| quote_ident(column))
                    .collect::<Vec<_>>()
                    .join(","),
                columns
                    .iter()
                    .enumerate()
                    .map(|(index, column)| {
                        if table
                            .columns
                            .iter()
                            .any(|held| held.name == *column && held.ty == ColumnType::Bytes)
                        {
                            format!("unhex(json_extract(value,'$[{index}].\"$bytes\"'))")
                        } else {
                            format!("json_extract(value,'$[{index}]')")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(","),
            ));
            params.push(Value::from(
                serde_json::to_string(&ids).expect("intent ids serialize"),
            ));
            params.push(Value::from(
                Value::from_iter(bases.into_iter().map(|(_, row)| row)).to_string(),
            ));
        }
        let sql = if shadows.is_empty() {
            query.sql.clone()
        } else {
            let keyword = |text: &str, word: &str| {
                text.get(..word.len())
                    .is_some_and(|head| head.eq_ignore_ascii_case(word))
                    && text[word.len()..].starts_with(char::is_whitespace)
            };
            let shadows = shadows.join(",");
            let authored = query.sql.trim_start();
            if keyword(authored, "WITH") {
                let rest = authored[4..].trim_start();
                if keyword(rest, "RECURSIVE") {
                    format!("WITH RECURSIVE {shadows}, {}", rest[9..].trim_start())
                } else {
                    format!("WITH {shadows}, {rest}")
                }
            } else {
                format!("WITH {shadows} {}", query.sql)
            }
        };
        Ok((sql, params, intent))
    }
}
