use super::observation::ChangeAccumulator;
use super::outbox::OutboxOp;
use super::storage::{base_table, quote_ident, visible_table, TABLE_GENERATIONS_KEY};
use super::SyncClient;
use crate::api::{
    CommandEffects, EchoRecord, QueryReadFailure, UnitRecord, UnitRestriction, UnitScopes,
    UnitStatus, WindowBase, WindowState,
};
use crate::schema::TableSchema;
use crate::values::{json_to_scope_map, scope_map_to_json};
use rusqlite::types::Value as SqlValue;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value};
use ssp2::segment::ColumnType;
use std::collections::{BTreeMap, BTreeSet};

/// §3.3/§4.8/§5.6 row ownership: rows whose local scope columns match
/// `effective` and that no entry of `owners` matches. `owners` holds the
/// pair scopes of every owner of the table (§3.3 row ownership); a scoped delete never removes a row one of them still covers.
/// Scope values bind by the column's declared type, as `row_id_predicate`
/// does. `Ok(None)` matches nothing (an empty map or value list); `Err(())`
/// is a missing local scope-column mapping (the fail-closed case).
pub(super) fn local_scope_predicate(
    table: &TableSchema,
    effective: &[(String, Vec<String>)],
    owners: &[Vec<(String, Vec<String>)>],
) -> Result<Option<(String, Vec<SqlValue>)>, ()> {
    if effective.is_empty() || effective.iter().any(|(_, values)| values.is_empty()) {
        return Ok(None);
    }
    // The annotation fixes the error type: a consumer's graph can bring more
    // `From<()>` impls (aws-lc-rs has two), and inference then fails.
    let column = |variable: &str| -> Result<(String, bool), ()> {
        let name = table.scope_column(variable).ok_or(())?;
        let column = table
            .columns
            .iter()
            .find(|column| column.name == name)
            .ok_or(())?;
        Ok((quote_ident(name), column.ty == ColumnType::Integer))
    };
    let mut clauses = Vec::new();
    let mut params = Vec::new();
    for (variable, values) in effective {
        let (key, integer) = column(variable)?;
        let holes = vec!["?"; values.len()].join(", ");
        clauses.push(if integer {
            params.extend(values.iter().cloned().map(SqlValue::Text));
            let seek = vec!["+CAST(? AS INTEGER)"; values.len()].join(", ");
            format!("{key} IN ({seek}) AND CAST({key} AS TEXT) IN ({holes})")
        } else {
            format!("{key} IN ({holes})")
        });
        params.extend(values.iter().cloned().map(SqlValue::Text));
    }
    // Owners bind as one JSON parameter per variable set, so the statement
    // keeps its size at any owner count; owners of one variable bind the
    // union of their values. An owner holding other values of a variable
    // `effective` names owns none of its rows and drops out. Values compare
    // as text, the exact semantics of the effective clauses.
    let mut groups: BTreeMap<Vec<&str>, Vec<Vec<&[String]>>> = BTreeMap::new();
    for owner in owners {
        if owner.is_empty()
            || owner.iter().any(|(variable, values)| {
                values.is_empty()
                    || effective.iter().any(|(name, wanted)| {
                        name == variable && wanted.iter().all(|value| !values.contains(value))
                    })
            })
        {
            continue;
        }
        let mut owner: Vec<_> = owner.iter().collect();
        owner.sort_by(|a, b| a.0.cmp(&b.0));
        groups
            .entry(
                owner
                    .iter()
                    .map(|(variable, _)| variable.as_str())
                    .collect(),
            )
            .or_default()
            .push(owner.iter().map(|(_, values)| values.as_slice()).collect());
    }
    let within = |variable: &str, list: &str| {
        let (key, integer) = column(variable)?;
        let key = if integer {
            format!("CAST({key} AS TEXT)")
        } else {
            key
        };
        Ok(format!("{key} IN (SELECT value FROM json_each({list}))"))
    };
    for (variables, tuples) in groups {
        if let [variable] = variables[..] {
            let values: BTreeSet<&String> = tuples.iter().flatten().copied().flatten().collect();
            params.push(SqlValue::Text(
                Value::from_iter(values.into_iter().cloned()).to_string(),
            ));
            clauses.push(format!("NOT {}", within(variable, "?")?));
        } else {
            params.push(SqlValue::Text(
                serde_json::to_string(&tuples).expect("owner tuples serialize"),
            ));
            let matches = variables
                .iter()
                .enumerate()
                .map(|(index, variable)| within(variable, &format!("o.value,'$[{index}]'")))
                .collect::<Result<Vec<_>, ()>>()?;
            clauses.push(format!(
                "NOT EXISTS (SELECT 1 FROM json_each(?) o WHERE {})",
                matches.join(" AND ")
            ));
        }
    }
    Ok(Some((clauses.join(" AND "), params)))
}

/// [`local_scope_predicate`] over decoded row values (retained rows).
pub(super) fn owns_local_row(
    table: &TableSchema,
    effective: &[(String, Vec<String>)],
    owners: &[Vec<(String, Vec<String>)>],
    values: &Map<String, Value>,
) -> bool {
    let matches = |scopes: &[(String, Vec<String>)]| {
        !scopes.is_empty()
            && scopes.iter().all(|(variable, allowed)| {
                table
                    .scope_column(variable)
                    .and_then(|column| values.get(column))
                    .filter(|value| !value.is_null())
                    .is_some_and(|value| {
                        allowed.contains(
                            &value
                                .as_str()
                                .map_or_else(|| value.to_string(), str::to_owned),
                        )
                    })
            })
    };
    matches(effective) && !owners.iter().any(|owner| matches(owner))
}

/// §4.8 deferred eviction record: (unit id, table, effective scope map).
type PendingEvict = (String, String, Vec<(String, Vec<String>)>);

/// §4.8: a stable key for a window base: variable + canonical fixed scopes.
pub(super) fn window_base_key(base: &WindowBase) -> String {
    format!(
        "{}\0{}",
        base.variable,
        ssp2::registration::canonical_unit_json(&scope_pairs(&base.fixed_scopes))
    )
}

/// The unit of one window value: the fixed scopes plus the value.
fn window_unit_scopes(base: &WindowBase, value: &str) -> UnitScopes {
    let mut scopes = base.fixed_scopes.clone();
    scopes.insert(base.variable.clone(), value.to_owned());
    scopes
}

/// A unit's scope map as the codec and the digests take it.
pub(super) fn scope_pairs(scopes: &UnitScopes) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = scopes
        .iter()
        .map(|(variable, value)| (variable.clone(), value.clone()))
        .collect();
    pairs.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    pairs
}

/// §4.1: the unit covers every table declaring all of its variables.
pub(super) fn covers(table: &TableSchema, scopes: &UnitScopes) -> bool {
    scopes
        .keys()
        .all(|variable| table.scope_column(variable).is_some())
}

/// §4.4: the effective scopes of the (unit, table) pair under `echo`: the
/// scope map as one-element lists plus the fenced lists. `None` when the
/// fence revoked the pair.
pub(super) fn pair_scopes(
    scopes: &UnitScopes,
    table: &str,
    echo: Option<&[EchoRecord]>,
) -> Option<Vec<(String, Vec<String>)>> {
    let fenced = echo.and_then(|echo| echo.iter().find(|record| record.table == table));
    if fenced.is_some_and(|record| record.status == "revoked") {
        return None;
    }
    let mut effective: BTreeMap<String, Vec<String>> = fenced
        .map(|record| record.scopes.clone())
        .unwrap_or_default();
    for (variable, value) in scopes {
        effective.insert(variable.clone(), vec![value.clone()]);
    }
    Some(effective.into_iter().collect())
}

/// §7.5 subset rule for one coverage value of `table`: its authority state
/// (`complete`, `pending`, `missing` or `revoked`) and whether a candidate is
/// `revoked`. A candidate is a persisted unit whose variables are a subset of
/// the entry's and whose values equal the entry's on them. `declared` also
/// requires that the table declares every variable of the unit; the read
/// sidecar holds no schema, and there the subset of the entry's variables,
/// which the table declares, implies it.
pub(super) fn entry_coverage(
    units: &[UnitRecord],
    table: &str,
    declared: Option<&TableSchema>,
    base: &WindowBase,
    value: &str,
) -> (&'static str, bool) {
    let entry = window_unit_scopes(base, value);
    let candidates: Vec<&UnitRecord> = units
        .iter()
        .filter(|unit| {
            declared.is_none_or(|schema| covers(schema, &unit.scopes))
                && unit
                    .scopes
                    .iter()
                    .all(|(variable, held)| entry.get(variable) == Some(held))
        })
        .collect();
    let complete = candidates.iter().any(|unit| {
        unit.status == UnitStatus::Active
            && (!unit.bootstrapping()
                || unit.restriction.as_ref().is_some_and(|restriction| {
                    !restriction.tables.iter().any(|name| name == table)
                }))
            && unit.echo.is_some()
            && pair_scopes(&unit.scopes, table, unit.echo.as_deref()).is_some_and(|effective| {
                entry
                    .keys()
                    .filter(|variable| !unit.scopes.contains_key(*variable))
                    .all(|variable| {
                        effective
                            .iter()
                            .find(|(name, _)| name == variable)
                            .is_none_or(|(_, values)| values.iter().any(|held| held == "*"))
                    })
            })
    });
    let revoked = candidates
        .iter()
        .any(|unit| unit.status == UnitStatus::Revoked);
    let state = if complete {
        "complete"
    } else if candidates.is_empty() {
        "missing"
    } else if candidates
        .iter()
        .any(|unit| matches!(unit.status, UnitStatus::Revoked | UnitStatus::Failed))
    {
        "revoked"
    } else {
        "pending"
    };
    (state, revoked)
}

/// §3.3 row ownership: the pair scopes of every owner of `table` except
/// `except_id`. An owner is active with a persisted echo and live or
/// post-bootstrap, or bootstrapping with a segment of the table in its
/// current bootstrap, or holding a restriction that excludes the table.
pub(super) fn unit_owners(
    units: &[UnitRecord],
    table: &TableSchema,
    except_id: &str,
) -> Vec<Vec<(String, Vec<String>)>> {
    units
        .iter()
        .filter(|unit| {
            unit.id != except_id
                && unit.status == UnitStatus::Active
                && unit.echo.is_some()
                && (!unit.bootstrapping()
                    || unit.seeded.contains(&table.name)
                    || unit
                        .restriction
                        .as_ref()
                        .is_some_and(|restriction| !restriction.tables.contains(&table.name)))
                && covers(table, &unit.scopes)
        })
        .filter_map(|unit| pair_scopes(&unit.scopes, &table.name, unit.echo.as_deref()))
        .collect()
}

/// §5.5 / §5.6: the unit's scope map, each value a one-element list.
pub(super) fn unit_scope_lists(scopes: &UnitScopes) -> Vec<(String, Vec<String>)> {
    scopes
        .iter()
        .map(|(variable, value)| (variable.clone(), vec![value.clone()]))
        .collect()
}

const UNIT_COLUMNS: &str =
    "id, scopes, explicit, status, reason_code, cursor, bootstrap_state, seeded, echo, restriction";

/// A unit row; a field that does not parse is a conversion failure, which
/// both read paths classify as `sync.local_corrupt`.
fn unit_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<UnitRecord> {
    fn json<T: serde::de::DeserializeOwned>(index: usize, raw: &str) -> rusqlite::Result<T> {
        serde_json::from_str(raw).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                index,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })
    }
    Ok(UnitRecord {
        id: row.get(0)?,
        scopes: json(1, &row.get::<_, String>(1)?)?,
        explicit: row.get::<_, i64>(2)? == 1,
        status: json(
            3,
            &serde_json::to_string(&row.get::<_, String>(3)?).expect("text"),
        )?,
        reason_code: row.get(4)?,
        cursor: row.get(5)?,
        bootstrap_state: row.get(6)?,
        seeded: json(7, &row.get::<_, String>(7)?)?,
        echo: row
            .get::<_, Option<String>>(8)?
            .map(|echo| json::<Vec<EchoRecord>>(8, &echo))
            .transpose()?
            .map(|echo| {
                if echo
                    .iter()
                    .all(|record| record.status == "active" || record.status == "revoked")
                {
                    Ok(echo)
                } else {
                    Err(rusqlite::Error::FromSqlConversionFailure(
                        8,
                        rusqlite::types::Type::Text,
                        "echo status is neither active nor revoked".into(),
                    ))
                }
            })
            .transpose()?,
        restriction: row
            .get::<_, Option<String>>(9)?
            .map(|raw| json::<UnitRestriction>(9, &raw))
            .transpose()?,
    })
}

/// Every unit in registration order (§4.1).
pub(super) fn load_units(conn: &Connection) -> rusqlite::Result<Vec<UnitRecord>> {
    conn.prepare_cached(&format!(
        "SELECT {UNIT_COLUMNS} FROM _syncular_units ORDER BY rowid"
    ))?
    .query_map([], unit_from_row)?
    .collect()
}

pub(super) fn get_unit(conn: &Connection, id: &str) -> rusqlite::Result<Option<UnitRecord>> {
    conn.query_row(
        &format!("SELECT {UNIT_COLUMNS} FROM _syncular_units WHERE id = ?1"),
        [id],
        unit_from_row,
    )
    .optional()
}

/// Insert or update in place: an update keeps the registration order. The
/// §5.6 applied-segment record ends when the cursor or the token changes.
pub(super) fn save_unit(conn: &Connection, unit: &UnitRecord) -> rusqlite::Result<()> {
    conn.prepare_cached(&format!(
        "INSERT INTO _syncular_units({UNIT_COLUMNS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
         ON CONFLICT(id) DO UPDATE SET explicit=excluded.explicit, status=excluded.status,
           reason_code=excluded.reason_code, cursor=excluded.cursor,
           bootstrap_state=excluded.bootstrap_state, seeded=excluded.seeded, echo=excluded.echo,
           restriction=excluded.restriction,
           applied=CASE WHEN cursor IS excluded.cursor
             AND bootstrap_state IS excluded.bootstrap_state THEN applied END"
    ))?
    .execute(rusqlite::params![
        unit.id,
        serde_json::to_string(&unit.scopes).expect("scope map serializes"),
        i64::from(unit.explicit),
        unit.status.name(),
        unit.reason_code,
        unit.cursor,
        unit.bootstrap_state,
        serde_json::to_string(&unit.seeded).expect("table list serializes"),
        unit.echo
            .as_ref()
            .map(|echo| serde_json::to_string(echo).expect("echo serializes")),
        unit.restriction
            .as_ref()
            .map(|restriction| serde_json::to_string(restriction).expect("restriction serializes")),
    ])
    .map(|_| ())
}

/// §5.6 applied-segment record of unit `id`: segment id → rows applied at
/// its current cursor and token.
pub(super) fn applied_rows(conn: &Connection, id: &str) -> rusqlite::Result<BTreeMap<String, i64>> {
    conn.query_row(
        "SELECT applied FROM _syncular_units WHERE id = ?1",
        [id],
        |row| row.get::<_, Option<String>>(0),
    )
    .optional()?
    .flatten()
    .map_or(Ok(BTreeMap::new()), |raw| {
        serde_json::from_str(&raw).map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })
    })
}

/// §5.6: `rows` rows of `segment_id` applied at unit `id`'s position. Runs
/// in the transaction that commits them.
pub(super) fn record_applied_rows(
    conn: &Connection,
    id: &str,
    segment_id: &str,
    rows: i64,
) -> rusqlite::Result<()> {
    conn.prepare_cached(
        "UPDATE _syncular_units SET applied=json_patch(coalesce(applied,'{}'),?1) WHERE id=?2",
    )?
    .execute(rusqlite::params![
        serde_json::json!({ segment_id: rows }).to_string(),
        id
    ])
    .map(|_| ())
}

/// §4.1 references: every window registry entry `(base, value)` holding a unit.
fn window_refs(conn: &Connection, unit_id: &str) -> rusqlite::Result<Vec<(String, String)>> {
    conn.prepare_cached("SELECT base, unit FROM _syncular_windows WHERE sub_id = ?1")?
        .query_map([unit_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect()
}

/// §7.4.3 reset, §2.1 log reset and local rebootstrap: keep the unit
/// registrations and discard the synced state of every unit outside `keep`,
/// so the next round sends the list and bootstraps those units. A schema bump
/// passes `restrictions`: every reset unit keeps its echo and takes its
/// restriction from the map, if any (§7.4.3); the other resets discard both.
/// The replica cursor survives only while a kept unit is live. The caller
/// owns the transaction.
pub(super) fn reset_units(
    conn: &Connection,
    keep: &BTreeSet<String>,
    restrictions: Option<&BTreeMap<String, UnitRestriction>>,
) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE _syncular_units SET status='active', reason_code=NULL, cursor=-1,
           bootstrap_state=NULL, seeded='[]', applied=NULL,
           echo=CASE WHEN ?2 IS NULL THEN NULL ELSE echo END,
           restriction=(SELECT value FROM json_each(?2) WHERE key=_syncular_units.id)
         WHERE id NOT IN (SELECT value FROM json_each(?1))",
        rusqlite::params![
            serde_json::to_string(keep).expect("unit ids serialize"),
            restrictions.map(|map| serde_json::to_string(map).expect("restrictions serialize")),
        ],
    )?;
    conn.execute_batch(
        "DELETE FROM _syncular_meta WHERE key IN ('echoDigest','registrationDigest');
         DELETE FROM _syncular_meta WHERE key='replicaCursor'
           AND NOT EXISTS (SELECT 1 FROM _syncular_units WHERE cursor IS NULL);",
    )
}

fn persisted_window_state(
    conn: &Connection,
    base: &WindowBase,
) -> Result<WindowState, QueryReadFailure> {
    let mut stmt = conn.prepare(
        "SELECT windows.unit, units.status, units.cursor, units.bootstrap_state
           FROM _syncular_windows AS windows
           LEFT JOIN _syncular_units AS units ON units.id = windows.sub_id
          WHERE windows.base = ?1
          ORDER BY windows.unit ASC",
    )?;
    let rows = stmt.query_map(rusqlite::params![window_base_key(base)], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<i64>>(2)?,
            row.get::<_, Option<String>>(3)?,
        ))
    })?;
    let mut units = Vec::new();
    let mut pending = Vec::new();
    let mut revoked = Vec::new();
    for row in rows {
        let (unit, status, cursor, bootstrap_state) = row?;
        if status.as_deref() == Some("revoked") {
            revoked.push(unit.clone());
        }
        // §4.8: complete iff registered, active and not bootstrapping.
        if status.as_deref() != Some("active")
            || cursor.is_some_and(|cursor| cursor < 0 || bootstrap_state.is_some())
        {
            pending.push(unit.clone());
        }
        units.push(unit);
    }
    Ok(WindowState {
        units,
        pending,
        revoked,
    })
}

impl SyncClient {
    pub(super) fn save_unit_scope_schema(&self) -> Result<(), String> {
        let declarations: BTreeMap<_, BTreeMap<_, _>> = self
            .schema
            .tables
            .iter()
            .map(|table| {
                (
                    table.name.clone(),
                    table
                        .scope_variables
                        .iter()
                        .map(|scope| {
                            (
                                scope.variable.clone(),
                                [scope.prefix.clone(), scope.column.clone()],
                            )
                        })
                        .collect(),
                )
            })
            .collect();
        self.set_meta(
            "subscriptionScopeSchema",
            &serde_json::to_string(&declarations).expect("scope schema serialization"),
        )?;
        let generations: BTreeMap<_, _> = self
            .schema
            .tables
            .iter()
            .filter_map(|table| Some((&table.name, table.generation.as_ref()?)))
            .collect();
        self.set_meta(
            TABLE_GENERATIONS_KEY,
            &serde_json::to_string(&generations).expect("generations serialize"),
        )
    }

    /// Drop units that cover no table of the running schema, with their window
    /// registry rows and pending evictions; never translate scopes. At a bump
    /// (§7.4.3) a unit also needs every variable unchanged in prefix and column
    /// on every table it covered before.
    pub(super) fn prune_unknown_units(&mut self, bump: bool) -> Result<(), String> {
        let previous: Option<BTreeMap<String, BTreeMap<String, [String; 2]>>> = if bump {
            self.get_meta("subscriptionScopeSchema")?
                .map(|raw| serde_json::from_str(&raw))
                .transpose()
                .map_err(|_| "sync.local_corrupt: invalid persisted scope schema".to_owned())?
        } else {
            None
        };
        // A table keeps the variables' meaning when each has the same prefix
        // and column as before. An old binary stored no declaration evidence;
        // matching names cannot prove unchanged meaning, so the app registers
        // again.
        let unchanged = |name: &str, variables: &[&String]| {
            let (Some(old), Some(table)) = (
                previous.as_ref().and_then(|previous| previous.get(name)),
                self.schema.table(name),
            ) else {
                return false;
            };
            variables.iter().all(|variable| {
                table
                    .scope_variables
                    .iter()
                    .find(|scope| &scope.variable == *variable)
                    .is_some_and(|scope| {
                        old.get(*variable) == Some(&[scope.prefix.clone(), scope.column.clone()])
                    })
            })
        };
        let compatible = |scopes: &UnitScopes| {
            if !self.schema.tables.iter().any(|table| covers(table, scopes)) {
                return false;
            }
            if !bump {
                return true;
            }
            let Some(previous) = &previous else {
                return false;
            };
            previous.iter().all(|(name, old)| {
                !scopes.keys().all(|variable| old.contains_key(variable))
                    || unchanged(name, &scopes.keys().collect::<Vec<_>>())
            })
        };
        let mut stale: BTreeSet<String> = self
            .stored(load_units(&self.conn))?
            .into_iter()
            .filter(|unit| !compatible(&unit.scopes))
            .map(|unit| unit.id)
            .collect();
        // A shrunk window's deferred eviction outlives its unit row and keeps
        // its per-table scopes. A table the schema no longer has cannot be
        // evicted, and at a bump a table whose scope declarations changed must
        // not be evicted by the outdated rule.
        for (id, table, effective) in self.load_pending_evictions()? {
            if self.schema.table(&table).is_none()
                || (bump
                    && !unchanged(
                        &table,
                        &effective
                            .iter()
                            .map(|(variable, _)| variable)
                            .collect::<Vec<_>>(),
                    ))
            {
                stale.insert(id);
            }
        }
        for id in &stale {
            for sql in [
                "DELETE FROM _syncular_windows WHERE sub_id = ?1",
                "DELETE FROM _syncular_pending_evictions WHERE unit_id = ?1",
                "DELETE FROM _syncular_units WHERE id = ?1",
            ] {
                self.conn
                    .execute(sql, rusqlite::params![id])
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            }
        }
        Ok(())
    }

    /// A unit-store result: a row that does not parse is `sync.local_corrupt`;
    /// every other SQLite error keeps its storage classification.
    pub(super) fn stored<T>(&self, result: rusqlite::Result<T>) -> Result<T, String> {
        result.map_err(|error| match error {
            rusqlite::Error::FromSqlConversionFailure(..) => {
                "sync.local_corrupt: persisted unit state is invalid".to_owned()
            }
            error => Self::sqlite_failure(&self.storage_failure, error),
        })
    }

    /// Whether a base or visible row matches the scope predicate; `false`
    /// without a local scope-column mapping. A SQLite failure is an error.
    pub(super) fn scoped_rows_exist(
        &self,
        table_name: &str,
        effective: &[(String, Vec<String>)],
        owners: &[Vec<(String, Vec<String>)>],
    ) -> Result<bool, String> {
        let Some(table) = self.schema.table(table_name) else {
            return Ok(false);
        };
        let Ok(Some((predicate, params))) = local_scope_predicate(table, effective, owners) else {
            return Ok(false);
        };
        for source in [base_table(table_name), visible_table(table_name)] {
            if self
                .conn
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {source} WHERE {predicate})"),
                    rusqlite::params_from_iter(&params),
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    // -- units (§4.1) ------------------------------------------------------------

    /// Every registered unit in registration order (§4.1).
    pub fn units(&self) -> Result<Vec<UnitRecord>, String> {
        self.stored(load_units(&self.conn))
    }

    pub fn unit(&self, id: &str) -> Result<Option<UnitRecord>, String> {
        self.stored(get_unit(&self.conn, id))
    }

    /// Register one unit (§4.1) and return its id.
    pub fn subscribe(&mut self, scopes: UnitScopes) -> Result<String, String> {
        Ok(self.subscribe_many(vec![scopes])?.remove(0))
    }

    /// Register several units in one local transaction and return their ids:
    /// one commit for all of them (on OPFS a commit costs milliseconds, so a
    /// cold start with hundreds of units pays it once). An error rolls back
    /// every registration of the call. Registering an active unit again
    /// changes nothing; a revoked unit re-arms (§3.3). A call that registers or
    /// re-arms a unit raises sync-needed with an interactive intent.
    pub fn subscribe_many(&mut self, units: Vec<UnitScopes>) -> Result<Vec<String>, String> {
        let rollback = self.capture();
        self.begin_observation("syncular_subscribe")?;
        let mut changed = false;
        let registered = (|| {
            let mut ids = Vec::with_capacity(units.len());
            let mut batch = ChangeAccumulator::default();
            for scopes in units {
                let (id, held) = self.hold_unit(scopes, true)?;
                if held {
                    if let Some(unit) = self.stored(get_unit(&self.conn, &id))? {
                        self.record_unit_windows(&mut batch, &unit)?;
                    }
                }
                changed |= held;
                ids.push(id);
            }
            self.finish_observation("syncular_subscribe", batch)?;
            Ok(ids)
        })();
        let ids = match registered {
            Ok(ids) => ids,
            Err(error) => {
                self.rollback_observation("syncular_subscribe");
                self.restore(rollback);
                return Err(error);
            }
        };
        if changed {
            self.registration_epoch = self.registration_epoch.wrapping_add(1);
            self.set_sync_needed(true, true);
        }
        Ok(ids)
    }

    /// Release the explicit reference to a unit. The unit leaves the
    /// registration list when no window base holds it (§4.1); its rows stay.
    pub fn unsubscribe(&mut self, id: &str) -> Result<(), String> {
        let Some(unit) = self.stored(get_unit(&self.conn, id))? else {
            return Ok(());
        };
        if !unit.explicit {
            return Ok(());
        }
        if !self.stored(window_refs(&self.conn, id))?.is_empty() {
            return self.stored(save_unit(
                &self.conn,
                &UnitRecord {
                    explicit: false,
                    ..unit
                },
            ));
        }
        let rollback = self.capture();
        self.begin_observation("syncular_unsubscribe")?;
        let removed = (|| {
            self.conn
                .execute("DELETE FROM _syncular_units WHERE id = ?1", [id])
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let mut batch = ChangeAccumulator::default();
            self.record_unit_windows(&mut batch, &unit)?;
            self.finish_observation("syncular_unsubscribe", batch)
        })();
        if let Err(error) = removed {
            self.rollback_observation("syncular_unsubscribe");
            self.restore(rollback);
            return Err(error);
        }
        self.registration_epoch = self.registration_epoch.wrapping_add(1);
        if unit.status == UnitStatus::Active {
            self.set_sync_needed(true, true);
        }
        Ok(())
    }

    /// Take one reference on a unit (§4.1): validate the scope map, register a
    /// new unit catching up with cursor `-1`, re-arm a revoked one (§3.3).
    /// Returns the id and whether the registration list changed.
    fn hold_unit(&mut self, scopes: UnitScopes, explicit: bool) -> Result<(String, bool), String> {
        if scopes.is_empty()
            || scopes.values().any(|value| value == "*")
            || !self
                .schema
                .tables
                .iter()
                .any(|table| covers(table, &scopes))
        {
            return Err("sync.invalid_subscription: a unit names one non-wildcard value per variable and covers a table".to_owned());
        }
        let id = ssp2::registration::unit_id(&scope_pairs(&scopes));
        let existing = self.stored(get_unit(&self.conn, &id))?;
        if let Some(existing) = existing
            .as_ref()
            .filter(|unit| unit.status != UnitStatus::Revoked)
        {
            if explicit && !existing.explicit {
                self.stored(save_unit(
                    &self.conn,
                    &UnitRecord {
                        explicit,
                        ..existing.clone()
                    },
                ))?;
            }
            return Ok((id, false));
        }
        self.delete_pending_evict(&id)?;
        self.stored(save_unit(
            &self.conn,
            &UnitRecord {
                id: id.clone(),
                scopes,
                explicit: explicit || existing.is_some_and(|unit| unit.explicit),
                status: UnitStatus::Active,
                reason_code: None,
                cursor: Some(-1),
                bootstrap_state: None,
                seeded: Vec::new(),
                echo: None,
                restriction: None,
            },
        ))?;
        Ok((id, true))
    }

    // -- windows (§4.8) -----------------------------------------------------------

    /// §4.8: set the windowed-in values of a base, one unit per value. Added
    /// values take a reference on their unit (a new unit bootstraps on the
    /// next sync); removed values release theirs, and a unit no reference
    /// holds leaves the registration list fused with its first eviction chunk
    /// (E1–E4). Idempotent; re-entry cancels a deferred eviction.
    pub fn set_window(
        &mut self,
        base: &WindowBase,
        units: &[String],
    ) -> Result<CommandEffects, String> {
        let base_key = window_base_key(base);
        let live = self.load_window_units(&base_key)?;
        let mut changed = false;
        // §7.8: the added values register in one transaction. §3.3: a held
        // value whose unit is revoked re-arms once per open core.
        let mut added: Vec<&String> = Vec::new();
        for value in units {
            let held = live.iter().find(|(held, _)| held == value);
            let rearm = match held {
                None => true,
                Some((_, id)) => {
                    !self.window_armed.contains(id)
                        && self
                            .stored(get_unit(&self.conn, id))?
                            .is_some_and(|unit| unit.status == UnitStatus::Revoked)
                }
            };
            if rearm {
                added.push(value);
            }
        }
        if !added.is_empty() {
            let rollback = self.capture();
            self.begin_observation("syncular_window")?;
            let widened = (|| {
                let mut batch = ChangeAccumulator::default();
                for value in &added {
                    let (id, registered) =
                        self.hold_unit(window_unit_scopes(base, value), false)?;
                    self.sync_needed |= registered;
                    if registered {
                        self.window_armed.insert(id.clone());
                    }
                    self.conn
                        .execute(
                            "INSERT OR REPLACE INTO _syncular_windows(base, unit, sub_id) VALUES (?1, ?2, ?3)",
                            rusqlite::params![base_key, value, id],
                        )
                        .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                    batch.window(&base_key, value);
                    // A registered or re-armed unit is a transition for every
                    // window value that references it.
                    if registered {
                        if let Some(unit) = self.stored(get_unit(&self.conn, &id))? {
                            self.record_unit_windows(&mut batch, &unit)?;
                        }
                    }
                }
                batch.status = true;
                self.finish_observation("syncular_window", batch)
            })();
            if let Err(error) = widened {
                self.rollback_observation("syncular_window");
                self.restore(rollback);
                return Err(error);
            }
            changed = true;
            self.registration_epoch = self.registration_epoch.wrapping_add(1);
        }
        for (value, id) in live {
            if units.contains(&value) {
                continue;
            }
            self.rebuild_overlay_if_dirty()?;
            let rollback = self.capture();
            self.begin_observation("syncular_window")?;
            let remaining = self.release_window_unit(&base_key, &value, &id);
            let remaining = match remaining {
                Ok(remaining) => remaining,
                Err(error) => {
                    self.rollback_observation("syncular_window");
                    self.restore(rollback);
                    return Err(error);
                }
            };
            changed = true;
            self.registration_epoch = self.registration_epoch.wrapping_add(1);
            if remaining {
                self.drain_pending_evictions()?;
            }
        }
        Ok(if changed && !self.transport_closed() {
            CommandEffects::interactive()
        } else {
            CommandEffects::none()
        })
    }

    /// §4.8 completeness oracle: the windowed-in values of a base and those
    /// whose unit is not complete. A value is complete once its unit is active
    /// and no longer bootstrapping; registration alone is not completeness.
    pub fn window_state(&self, base: &WindowBase) -> Result<WindowState, String> {
        persisted_window_state(&self.conn, base).map_err(|failure| failure.message)
    }

    /// Registry rows for a base, ordered by value: (value, unit id).
    fn load_window_units(&self, base_key: &str) -> Result<Vec<(String, String)>, String> {
        let mut statement = self
            .conn
            .prepare_cached(
                "SELECT unit, sub_id FROM _syncular_windows WHERE base = ?1 ORDER BY unit ASC",
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let rows = statement
            .query_map([base_key], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        rows.collect::<Result<_, _>>()
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    /// §4.8: the window-domain changes of one unit transition, the one path
    /// every transition site takes: one per window value that references the
    /// unit or, when none does, one for the base derived from its scope map
    /// (the variable first in code-unit order and its value; the other
    /// variables its fixed scopes). A transition adds no table change.
    pub(super) fn record_unit_windows(
        &self,
        batch: &mut ChangeAccumulator,
        unit: &UnitRecord,
    ) -> Result<(), String> {
        let refs = self.stored(window_refs(&self.conn, &unit.id))?;
        if refs.is_empty() {
            let mut pairs = scope_pairs(&unit.scopes).into_iter();
            if let Some((variable, value)) = pairs.next() {
                let base = WindowBase {
                    variable,
                    fixed_scopes: pairs.collect(),
                };
                batch.window(&window_base_key(&base), &value);
            }
        }
        for (base_key, value) in refs {
            batch.window(&base_key, &value);
        }
        Ok(())
    }

    /// §4.8: release a window value's reference inside the caller's
    /// observation. When no reference holds the unit, unregister it fused with
    /// its first eviction chunk (E3): delete the rows of every covered table
    /// matching the persisted echo, except rows pinned by the outbox (E1) or
    /// owned by another unit (§3.3), and park the per-table scopes of what
    /// remains in the pending-eviction registry. Fails closed without a local
    /// scope-column mapping. Returns whether unpinned rows remain.
    fn release_window_unit(
        &mut self,
        base_key: &str,
        value: &str,
        id: &str,
    ) -> Result<bool, String> {
        self.conn
            .execute(
                "DELETE FROM _syncular_windows WHERE base = ?1 AND unit = ?2",
                rusqlite::params![base_key, value],
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        self.window_armed.remove(id);
        let mut batch = ChangeAccumulator::default();
        batch.window(base_key, value);
        batch.status = true;
        let unit = self.stored(get_unit(&self.conn, id))?;
        let mut remaining = false;
        if let Some(unit) = unit.filter(|unit| !unit.explicit) {
            if self.stored(window_refs(&self.conn, id))?.is_empty() {
                let units = self.stored(load_units(&self.conn))?;
                self.conn
                    .execute("DELETE FROM _syncular_units WHERE id = ?1", [id])
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                self.sync_needed = true;
                for table in self.schema.tables.clone() {
                    let Some(effective) = unit
                        .echo
                        .as_deref()
                        .filter(|_| covers(&table, &unit.scopes))
                        .and_then(|echo| pair_scopes(&unit.scopes, &table.name, Some(echo)))
                    else {
                        continue;
                    };
                    let pinned = self.pinned_row_ids(&table.name);
                    let owners = unit_owners(&units, &table, id);
                    let (more, deferred) =
                        self.evict_scope_rows(&table.name, &effective, &owners, &pinned)?;
                    remaining |= more;
                    if deferred {
                        self.save_pending_evict(id, &table.name, &effective)?;
                    }
                    self.record_scope_map(&mut batch, &table.name, &effective);
                }
            }
        }
        self.finish_observation("syncular_window", batch)?;
        Ok(remaining)
    }

    /// §4.8 E1: delete base rows owned by the effective scopes
    /// ([`local_scope_predicate`]) EXCEPT pinned primary keys. Returns (more
    /// unpinned work, any scoped rows remain). A missing scope-column mapping
    /// fails without deleting rows.
    pub(super) fn evict_scope_rows(
        &self,
        table_name: &str,
        effective: &[(String, Vec<String>)],
        owners: &[Vec<(String, Vec<String>)>],
        pinned: &std::collections::HashSet<String>,
    ) -> Result<(bool, bool), String> {
        let table = self.schema.table(table_name).ok_or("sync.unknown_table")?;
        let Some((scope, mut params)) = local_scope_predicate(table, effective, owners)
            .map_err(|()| "sync.scope_revoked".to_owned())?
        else {
            return Ok((false, false));
        };
        let scope_params = params.len();
        let pk = quote_ident(&table.primary_key);
        // Pinned ids are rowId text; the text form matches every key type.
        let predicate = if pinned.is_empty() {
            scope.clone()
        } else {
            params.extend(pinned.iter().cloned().map(SqlValue::Text));
            let holes = vec!["?"; pinned.len()].join(", ");
            format!("{scope} AND CAST({pk} AS TEXT) NOT IN ({holes})")
        };
        let base = base_table(table_name);
        let visible = visible_table(table_name);
        let mut ids: Vec<SqlValue> = Vec::new();
        for source in [&base, &visible] {
            let mut stmt = self
                .conn
                .prepare_cached(&format!(
                    "SELECT {pk} FROM {source} WHERE {predicate} LIMIT 1024"
                ))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            ids = stmt
                .query_map(rusqlite::params_from_iter(&params), |row| row.get(0))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?
                .collect::<Result<_, _>>()
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            if !ids.is_empty() {
                break;
            }
        }
        if !ids.is_empty() {
            for id in &ids {
                self.conn
                    .execute(
                        "DELETE FROM _syncular_acked_rows WHERE tbl=?1 AND id=?2",
                        rusqlite::params![table_name, id],
                    )
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            }
            let holes = vec!["?"; ids.len()].join(", ");
            for source in [&base, &visible] {
                self.conn
                    .execute(
                        &format!("DELETE FROM {source} WHERE {pk} IN ({holes})"),
                        rusqlite::params_from_iter(&ids),
                    )
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            }
        }
        let mut remaining = false;
        let mut deferred = false;
        for source in [&base, &visible] {
            remaining |= self
                .conn
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {source} WHERE {predicate})"),
                    rusqlite::params_from_iter(&params),
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            deferred |= self
                .conn
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {source} WHERE {scope})"),
                    rusqlite::params_from_iter(&params[..scope_params]),
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        Ok((remaining, deferred))
    }

    /// §4.8 E1: continue deferred evictions after the outbox drains or between
    /// chunks, retaining outbox pins and their durable marker. A unit that
    /// re-entered the window has no pending entry left.
    pub(super) fn drain_pending_evictions(&mut self) -> Result<(), String> {
        let pending = self.load_pending_evictions()?;
        if pending.is_empty() {
            return Ok(());
        }
        self.rebuild_overlay_if_dirty()?;
        for (unit_id, table_name, effective) in pending {
            let Some(table) = self.schema.table(&table_name).cloned() else {
                self.delete_pending_evict_table(&unit_id, &table_name)?;
                continue;
            };
            loop {
                std::thread::yield_now();
                self.begin_observation("syncular_evict")?;
                let chunk = (|| {
                    let pinned = self.pinned_row_ids(&table_name);
                    let owners =
                        unit_owners(&self.stored(load_units(&self.conn))?, &table, &unit_id);
                    let (remaining, deferred) =
                        self.evict_scope_rows(&table_name, &effective, &owners, &pinned)?;
                    if !deferred {
                        self.delete_pending_evict_table(&unit_id, &table_name)?;
                    }
                    let mut batch = ChangeAccumulator::default();
                    self.record_scope_map(&mut batch, &table_name, &effective);
                    self.finish_observation("syncular_evict", batch)?;
                    Ok(remaining)
                })();
                match chunk {
                    Ok(true) => {}
                    Ok(false) => break,
                    Err(error) => {
                        self.rollback_observation("syncular_evict");
                        return Err(error);
                    }
                }
            }
        }
        Ok(())
    }

    /// §4.8 E1: primary keys of `table` referenced by a pending outbox
    /// commit — rows that MUST NOT be evicted until the commit drains.
    fn pinned_row_ids(&self, table: &str) -> std::collections::HashSet<String> {
        let mut pinned = std::collections::HashSet::new();
        for commit in self
            .outbox
            .iter()
            .map(|commit| &**commit)
            .chain(self.failed_commits.iter().map(|(commit, _)| commit))
        {
            for op in &commit.ops {
                if op.table == table {
                    pinned.insert(op.row_id.clone());
                }
            }
        }
        pinned
    }

    fn save_pending_evict(
        &self,
        unit_id: &str,
        table: &str,
        effective: &[(String, Vec<String>)],
    ) -> Result<(), String> {
        self.conn.execute(
            "INSERT OR REPLACE INTO _syncular_pending_evictions(unit_id, tbl, effective_scopes) VALUES (?1, ?2, ?3)",
            rusqlite::params![unit_id, table, scope_map_to_json(effective).to_string()],
        ).map(|_| ()).map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    /// Re-entry cancels every pending eviction of the unit.
    fn delete_pending_evict(&self, unit_id: &str) -> Result<(), String> {
        self.conn
            .execute(
                "DELETE FROM _syncular_pending_evictions WHERE unit_id = ?1",
                [unit_id],
            )
            .map(|_| ())
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    fn delete_pending_evict_table(&self, unit_id: &str, table: &str) -> Result<(), String> {
        self.conn
            .execute(
                "DELETE FROM _syncular_pending_evictions WHERE unit_id = ?1 AND tbl = ?2",
                [unit_id, table],
            )
            .map(|_| ())
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    pub(super) fn load_pending_evictions(&self) -> Result<Vec<PendingEvict>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT unit_id, tbl, effective_scopes FROM _syncular_pending_evictions")
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        rows.map(|row| {
            let (unit_id, table, json) =
                row.map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let value: Value = serde_json::from_str(&json)
                .map_err(|_| "sync.local_corrupt: invalid pending eviction scopes".to_owned())?;
            let effective = json_to_scope_map(&value)
                .map_err(|_| "sync.local_corrupt: invalid pending eviction scopes".to_owned())?;
            Ok((unit_id, table, effective))
        })
        .collect()
    }

    /// Whether `table` has pending outbox intent, and whether it has protected
    /// (acknowledged or retained failed) intent.
    pub(super) fn table_intent(&self, table: &str) -> Result<(bool, bool), String> {
        let touches = |op: &OutboxOp| op.table == table;
        Ok((
            self.outbox
                .iter()
                .flat_map(|commit| &commit.ops)
                .any(touches),
            self.failed_commits
                .iter()
                .flat_map(|(commit, _)| &commit.ops)
                .any(touches)
                || self
                    .conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM _syncular_acked_rows WHERE tbl=?1)",
                        [table],
                        |row| row.get(0),
                    )
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?,
        ))
    }
}
