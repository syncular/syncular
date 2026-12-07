//! Wire version 4 client behaviour against a scripted transport (SPEC §4):
//! the unit store, the registration list and digest, PROGRESS, the replica
//! cursor and join rule J, the live-section unit filter, resets, revocation,
//! the version guard, windows as sets of units, the outbox sequence and the
//! §9 upgrade of a version 3 replica. The scenarios mirror
//! `packages/web-client/test/units.test.ts` one for one.
use super::snapshots::SnapshotReadRequest;
use super::storage::{replica_cursor, TABLE_GENERATIONS_KEY};
use super::windows::{entry_coverage, scope_pairs, unit_owners, window_base_key};
use super::{SyncClient, LOG_EPOCH_KEY};
use crate::api::{
    AuthorityIntent, AuthorityQuery, AuthorityReadResult, ClientChangeBatch, ClientLimits,
    CommitOutcomeStatus, LocalDataPurgeInput, LocalDataPurgeTarget, Mutation, SchemaFloor,
    SyncIntent, SyncOutcome, SyncReport, UnitRecord, UnitRestriction, UnitScopes, UnitStatus,
    WindowBase, WindowCoverage, WindowState,
};
use crate::transport::{SegmentRequest, Transport, TransportError};
use crate::values::encode_row_json;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use ssp2::decode::WIRE_VERSION;
use ssp2::model::{EchoStatus, FencedRecord};
use ssp2::model::{Frame, LiveStatus, Message, MsgKind, Op, OpResult, PushStatus, SubStatus};
use ssp2::primitives::RawJson;
use ssp2::segment::{encode_rows_segment, SegmentRow};
use ssp2::segment::{ColumnValue, RowsSegment};
use ssp2::{decode_message, encode_message};
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::sync::Arc;

const ECHO: [u8; 32] = [7; 32];

fn schema() -> Value {
    json!({"version": 1, "tables": [
        {"name": "tasks", "primaryKey": "id", "columns": [
            {"name": "id", "type": "string", "nullable": false},
            {"name": "project_id", "type": "string", "nullable": false},
            {"name": "title", "type": "string", "nullable": false}],
         "scopes": [{"pattern": "project:{project_id}"}]},
        {"name": "notes", "primaryKey": "id", "columns": [
            {"name": "id", "type": "string", "nullable": false},
            {"name": "project_id", "type": "string", "nullable": false},
            {"name": "org_id", "type": "string", "nullable": false},
            {"name": "body", "type": "string", "nullable": false}],
         "scopes": [{"pattern": "project:{project_id}"}, {"pattern": "org:{org_id}"}]}]})
}

fn scopes(pairs: &[(&str, &str)]) -> UnitScopes {
    pairs
        .iter()
        .map(|(variable, value)| ((*variable).to_owned(), (*value).to_owned()))
        .collect()
}

fn p1() -> UnitScopes {
    scopes(&[("project_id", "p1")])
}

fn p2() -> UnitScopes {
    scopes(&[("project_id", "p2")])
}

fn org() -> UnitScopes {
    scopes(&[("org_id", "o1")])
}

fn id_of(unit: &UnitScopes) -> String {
    ssp2::registration::unit_id(&scope_pairs(unit))
}

fn start(id: &str, status: SubStatus, bootstrap: bool, fenced: Vec<FencedRecord>) -> Frame {
    Frame::SubStart {
        id: id.to_owned(),
        status,
        reason_code: match status {
            SubStatus::Active => String::new(),
            SubStatus::Revoked => "sync.scope_revoked".to_owned(),
            SubStatus::Reset => "sync.cursor_expired".to_owned(),
        },
        bootstrap,
        fenced,
    }
}

fn end(next_cursor: i64, bootstrap_state: Option<&str>) -> Frame {
    Frame::SubEnd {
        next_cursor,
        bootstrap_state: bootstrap_state.map(|token| RawJson(token.to_owned())),
    }
}

fn fenced(table: &str, status: EchoStatus, values: &[(&str, &str)]) -> FencedRecord {
    FencedRecord {
        table: table.to_owned(),
        status,
        scopes: values
            .iter()
            .map(|(variable, value)| ((*variable).to_owned(), vec![(*value).to_owned()]))
            .collect(),
    }
}

/// A test client with its scripted transport. Segment rows stand at
/// version 1 unless `rows_at` names another.
struct Harness {
    client: SyncClient,
    transport: Script,
}

#[derive(Default)]
struct Script {
    requests: Vec<Vec<Frame>>,
    replies: VecDeque<Vec<u8>>,
    sent: Vec<String>,
}

impl Transport for Script {
    fn sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        self.requests
            .push(decode_message(request).expect("a request").frames);
        Ok(self.replies.pop_front().expect("no scripted response"))
    }

    fn realtime_sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        self.sync(request)
    }

    fn download_segment(
        &mut self,
        _request: &SegmentRequest,
        _on_progress: &mut dyn FnMut(u64),
    ) -> Result<Vec<u8>, TransportError> {
        Err(TransportError::new(
            "test.no_segments",
            "inline segments only",
        ))
    }

    fn realtime_connect(&mut self, _client_id: &str) -> Result<(), TransportError> {
        Ok(())
    }

    fn realtime_send(&mut self, text: &str) -> Result<(), TransportError> {
        self.sent.push(text.to_owned());
        Ok(())
    }

    fn realtime_close(&mut self) -> Result<(), TransportError> {
        Ok(())
    }
}

fn response(frames: Vec<Frame>) -> Vec<u8> {
    let mut all = vec![Frame::RespHeader {
        required_schema_version: None,
        latest_schema_version: None,
        log_epoch: "e1".into(),
        reset_required: false,
    }];
    all.extend(frames);
    encode_message(&Message {
        wire_version: WIRE_VERSION,
        msg_kind: MsgKind::Response,
        frames: all,
    })
}

impl Harness {
    fn new() -> Self {
        Self::over(
            SyncClient::new("units-client".into(), &schema(), ClientLimits::default()).unwrap(),
        )
    }

    fn over(client: SyncClient) -> Self {
        client.set_meta(LOG_EPOCH_KEY, "e1").unwrap();
        Self {
            client,
            transport: Script::default(),
        }
    }

    fn round(&mut self, frames: Vec<Frame>) -> SyncReport {
        self.transport.replies.push_back(response(frames));
        match self.client.sync(&mut self.transport) {
            SyncOutcome::Ok(report) => report,
            outcome => panic!("round failed: {outcome:?}"),
        }
    }

    fn last(&self) -> &[Frame] {
        self.transport.requests.last().expect("a request")
    }

    fn ids(&self, table: &str) -> Vec<String> {
        self.client
            .query(&format!("SELECT id FROM {table} ORDER BY id"), &[])
            .unwrap()
            .into_iter()
            .map(|row| row["id"].as_str().unwrap().to_owned())
            .collect()
    }

    fn tasks(&self) -> Vec<Value> {
        self.client
            .query("SELECT id, project_id, title FROM tasks", &[])
            .unwrap()
            .into_iter()
            .map(Value::Object)
            .collect()
    }

    fn unit(&self, unit: &UnitScopes) -> UnitRecord {
        self.client
            .unit(&id_of(unit))
            .unwrap()
            .expect("a registered unit")
    }

    fn rows_at(&self, table: &str, version: i64, rows: &[&[&str]]) -> Frame {
        let schema = self.client.schema.table(table).unwrap();
        Frame::SegmentInline {
            payload: encode_rows_segment(&RowsSegment {
                table: table.to_owned(),
                schema_version: self.client.schema.version,
                columns: schema.wire_columns.clone(),
                blocks: if rows.is_empty() {
                    Vec::new()
                } else {
                    vec![rows
                        .iter()
                        .map(|values| SegmentRow {
                            server_version: version,
                            values: values
                                .iter()
                                .map(|value| Some(ColumnValue::String((*value).to_owned())))
                                .collect(),
                        })
                        .collect()]
                },
            }),
        }
    }

    fn rows(&self, table: &str, rows: &[&[&str]]) -> Frame {
        self.rows_at(table, 1, rows)
    }

    /// A complete bootstrap section with one page per table.
    fn bootstrap(
        &self,
        unit: &UnitScopes,
        pin: i64,
        pages: Vec<Frame>,
        echo: Vec<FencedRecord>,
    ) -> Vec<Frame> {
        let mut frames = vec![start(&id_of(unit), SubStatus::Active, true, echo)];
        frames.extend(pages);
        frames.push(end(pin, None));
        frames
    }

    /// One `COMMIT`; each change is `(table, op, values, rowVersion)`.
    fn commit(&self, commit_seq: i64, changes: &[(&str, Op, &[&str], i64)]) -> Frame {
        let mut tables: Vec<String> = Vec::new();
        let changes = changes
            .iter()
            .map(|(table, op, values, row_version)| {
                if !tables.iter().any(|known| known == table) {
                    tables.push((*table).to_owned());
                }
                let schema = self.client.schema.table(table).unwrap();
                let mut change_scopes = vec![("project_id".to_owned(), values[1].to_owned())];
                if *table == "notes" {
                    change_scopes.insert(0, ("org_id".to_owned(), values[2].to_owned()));
                }
                ssp2::model::Change {
                    table_index: tables.iter().position(|known| known == table).unwrap() as u16,
                    row_id: values[0].to_owned(),
                    op: *op,
                    row_version: *row_version,
                    scopes: change_scopes,
                    row: (*op == Op::Upsert).then(|| {
                        let row = schema
                            .columns
                            .iter()
                            .zip(values.iter())
                            .map(|(column, value)| (column.name.clone(), Value::from(*value)))
                            .collect();
                        encode_row_json(schema, values[0], &row, &self.client.encryption).unwrap()
                    }),
                }
            })
            .collect();
        Frame::Commit {
            commit_seq,
            created_at_ms: 1,
            actor_id: "actor".into(),
            tables,
            changes,
        }
    }
}

fn live(through_seq: i64, commits: Vec<Frame>) -> Vec<Frame> {
    let mut frames = vec![Frame::LiveStart {
        status: LiveStatus::Active,
        reason_code: String::new(),
    }];
    frames.extend(commits);
    frames.push(Frame::LiveEnd {
        through_seq,
        echo_digest: Some(ECHO),
    });
    frames
}

fn concat(parts: Vec<Vec<Frame>>) -> Vec<Frame> {
    parts.into_iter().flatten().collect()
}

fn units_of(frames: &[Frame]) -> Vec<Vec<(String, String)>> {
    frames
        .iter()
        .filter_map(|frame| match frame {
            Frame::Unit { scopes } => Some(scopes.clone()),
            _ => None,
        })
        .collect()
}

fn progress_of(frames: &[Frame]) -> Vec<(String, i64, Option<String>)> {
    frames
        .iter()
        .filter_map(|frame| match frame {
            Frame::Progress {
                id,
                cursor,
                bootstrap_state,
            } => Some((
                id.clone(),
                *cursor,
                bootstrap_state.clone().map(|token| token.0),
            )),
            _ => None,
        })
        .collect()
}

fn pull_of(frames: &[Frame]) -> (i64, [u8; 32], Option<[u8; 32]>) {
    frames
        .iter()
        .find_map(|frame| match frame {
            Frame::PullHeader {
                cursor,
                registration_digest,
                echo_digest,
                ..
            } => Some((*cursor, *registration_digest, *echo_digest)),
            _ => None,
        })
        .expect("a pull header")
}

fn upsert(table: &str, values: &[(&str, &str)]) -> Mutation {
    Mutation::Upsert {
        table: table.to_owned(),
        values: values
            .iter()
            .map(|(column, value)| ((*column).to_owned(), Value::from(*value)))
            .collect(),
        base_version: None,
    }
}

fn applied(client_commit_id: &str, commit_seq: i64) -> Frame {
    Frame::PushResult {
        client_commit_id: client_commit_id.to_owned(),
        status: PushStatus::Applied,
        commit_seq: Some(commit_seq),
        results: vec![OpResult::Applied { op_index: 0 }],
    }
}

fn rejected(client_commit_id: &str, code: &str) -> Frame {
    Frame::PushResult {
        client_commit_id: client_commit_id.to_owned(),
        status: PushStatus::Rejected,
        commit_seq: None,
        results: vec![OpResult::Error {
            op_index: 0,
            code: code.to_owned(),
            message: "refused".to_owned(),
            retryable: false,
        }],
    }
}

// -- §4.1 registration list -----------------------------------------------------

#[test]
fn a_unit_registers_once_travels_while_it_changed_and_is_referenced_by_digest_after() {
    let mut h = Harness::new();
    let id = h.client.subscribe(p1()).unwrap();
    assert_eq!(id, id_of(&p1()));
    assert_eq!(h.client.subscribe(p1()).unwrap(), id);
    let pages = vec![
        h.rows("notes", &[&["n1", "p1", "o1", "b"]]),
        h.rows("tasks", &[&["t1", "p1", "a"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 5, pages, vec![]),
        live(5, vec![]),
    ]));
    let first = h.last().to_vec();
    let (cursor, digest, echo) = pull_of(&first);
    assert_eq!(cursor, -1);
    assert_eq!(
        digest,
        ssp2::registration::registration_digest([scope_pairs(&p1()).as_slice()])
    );
    assert_eq!(echo, None);
    assert_eq!(units_of(&first), vec![scope_pairs(&p1())]);
    assert_eq!(progress_of(&first), vec![(id.clone(), -1, None)]);
    assert!(matches!(
        first.first(),
        Some(Frame::ReqHeader { outbox_id: Some(outbox), .. }) if outbox.len() == 36
    ));
    // One unit covers both tables declaring its variable (§4.1).
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    assert_eq!(h.ids("notes"), vec!["n1"]);
    assert_eq!(h.unit(&p1()).cursor, None);
    let read = h
        .client
        .snapshot_read(
            &SnapshotReadRequest {
                units: vec![id.clone()],
                ..Default::default()
            },
            None,
        )
        .unwrap();
    assert_eq!(
        serde_json::to_value(&read.units).unwrap(),
        json!([{"state": "known", "id": id, "status": "active", "live": true, "cursor": 5,
            "hasResumeToken": false, "bootstrapComplete": true, "knownPendingPages": false}])
    );

    h.round(live(5, vec![]));
    let quiet = h.last().to_vec();
    assert!(units_of(&quiet).is_empty());
    assert!(progress_of(&quiet).is_empty());
    assert_eq!(pull_of(&quiet).0, 5);
    assert_eq!(pull_of(&quiet).2, Some(ECHO));

    let second = h.client.subscribe(p2()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p2(), 6, pages, vec![]),
        live(6, vec![]),
    ]));
    assert_eq!(
        units_of(h.last()),
        vec![scope_pairs(&p1()), scope_pairs(&p2())]
    );
    assert_eq!(progress_of(h.last()), vec![(second, -1, None)]);
}

#[test]
fn unregistered_keeps_every_cursor_and_sends_the_list_in_the_next_round_at_once() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    h.round(live(3, vec![]));
    assert!(units_of(h.last()).is_empty());
    h.client.drain_sync_intents();
    h.round(vec![
        Frame::LiveStart {
            status: LiveStatus::Unregistered,
            reason_code: String::new(),
        },
        Frame::LiveEnd {
            through_seq: -1,
            echo_digest: None,
        },
    ]);
    assert!(h.client.sync_needed());
    assert!(matches!(
        h.client.drain_sync_intents().as_slice(),
        [.., SyncIntent::Interactive]
    ));
    assert_eq!(h.client.diagnostics_snapshot().unwrap().replica_cursor, 3);
    h.round(live(3, vec![]));
    assert_eq!(units_of(h.last()), vec![scope_pairs(&p1())]);
    assert_eq!(pull_of(h.last()).0, 3);
}

#[test]
fn a_scope_map_without_a_value_with_a_wildcard_or_covering_no_table_is_refused() {
    let mut h = Harness::new();
    for unit in [
        UnitScopes::new(),
        scopes(&[("project_id", "*")]),
        scopes(&[("tenant_id", "t1")]),
    ] {
        let error = h.client.subscribe(unit).unwrap_err();
        assert!(error.starts_with("sync.invalid_subscription"), "{error}");
    }
    assert!(h.client.units().unwrap().is_empty());
}

// -- §4.5 replica cursor and live section ---------------------------------------

#[test]
fn join_rule_j_keeps_a_post_bootstrap_unit_catching_up_until_t_reaches_r() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 10, pages, vec![]),
        live(10, vec![]),
    ]));
    let b = h.client.subscribe(p2()).unwrap();
    // B completes at pin 4; the section is cut at T = 7, below R = 10.
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p2(), 4, pages, vec![]),
        live(7, vec![]),
    ]));
    assert_eq!(h.unit(&p2()).cursor, Some(7));
    assert_eq!(h.unit(&p1()).cursor, None);
    assert_eq!(h.client.diagnostics_snapshot().unwrap().replica_cursor, 10);
    assert!(h.client.sync_needed());
    h.round(live(12, vec![]));
    assert_eq!(progress_of(h.last()), vec![(b, 7, None)]);
    assert_eq!(h.unit(&p2()).cursor, None);
    assert_eq!(h.client.diagnostics_snapshot().unwrap().replica_cursor, 12);
}

#[test]
fn the_client_applies_only_changes_matching_a_live_or_post_bootstrap_unit() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 2, pages, vec![]),
        live(2, vec![]),
    ]));
    let p2_id = h.client.subscribe(p2()).unwrap();
    // P2 is still bootstrapping: its section carries a resume token.
    let commit = h.commit(
        3,
        &[
            ("tasks", Op::Upsert, &["t1", "p1", "a"], 2),
            ("tasks", Op::Upsert, &["t2", "p2", "b"], 2),
            ("tasks", Op::Upsert, &["t3", "p3", "c"], 2),
        ],
    );
    h.round(concat(vec![
        vec![
            start(&p2_id, SubStatus::Active, true, vec![]),
            h.rows("notes", &[]),
            end(5, Some(r#"{"t":1}"#)),
        ],
        live(5, vec![commit]),
    ]));
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    let unit = h.unit(&p2());
    assert_eq!(
        (unit.cursor, unit.seeded),
        (Some(5), vec!["notes".to_owned()])
    );
}

#[test]
fn a_replica_reset_bootstraps_live_units_again_and_keeps_post_bootstrap_cursors() {
    let mut h = Harness::new();
    let a = h.client.subscribe(p1()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[&["t1", "p1", "a"]])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 10, pages, vec![]),
        live(10, vec![]),
    ]));
    h.client.subscribe(p2()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p2(), 4, pages, vec![]),
        live(7, vec![]),
    ]));
    let report = h.round(vec![
        Frame::LiveStart {
            status: LiveStatus::Reset,
            reason_code: "sync.cursor_expired".into(),
        },
        Frame::LiveEnd {
            through_seq: -1,
            echo_digest: Some(ECHO),
        },
    ]);
    assert_eq!(report.resets, vec![a]);
    let unit = h.unit(&p1());
    assert_eq!(
        (unit.cursor, unit.reason_code.as_deref()),
        (Some(-1), Some("sync.cursor_expired"))
    );
    assert_eq!(h.unit(&p2()).cursor, Some(7));
    let diagnostics = h.client.diagnostics_snapshot().unwrap();
    assert_eq!(diagnostics.replica_cursor, -1);
    assert_eq!(
        (diagnostics.units.reset, diagnostics.units.complete),
        (1, 1)
    );
    // A reset is staleness, never a purge.
    assert_eq!(h.ids("tasks"), vec!["t1"]);
}

// -- §3.3 revocation, purge and row ownership -----------------------------------

#[test]
fn a_revoked_unit_purges_its_echo_scopes_except_rows_another_unit_owns_then_rearms() {
    let mut h = Harness::new();
    let a = h.client.subscribe(p1()).unwrap();
    h.client.subscribe(org()).unwrap();
    let pages = vec![
        h.rows(
            "notes",
            &[&["n1", "p1", "o1", "x"], &["n2", "p1", "o2", "y"]],
        ),
        h.rows("tasks", &[&["t1", "p1", "a"]]),
    ];
    let org_pages = vec![h.rows("notes", &[&["n1", "p1", "o1", "x"]])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        h.bootstrap(&org(), 3, org_pages, vec![]),
        live(3, vec![]),
    ]));
    assert_eq!(h.ids("notes"), vec!["n1", "n2"]);
    let report = h.round(concat(vec![
        vec![start(&a, SubStatus::Revoked, false, vec![]), end(3, None)],
        live(3, vec![]),
    ]));
    assert_eq!(report.revoked, vec![a.clone()]);
    // n1 lies in the org unit's scope too: that unit owns it.
    assert_eq!(h.ids("notes"), vec!["n1"]);
    assert!(h.ids("tasks").is_empty());
    assert_eq!(h.unit(&p1()).status, UnitStatus::Revoked);
    h.round(live(3, vec![]));
    assert_eq!(units_of(h.last()), vec![scope_pairs(&org())]);
    h.client.subscribe(p1()).unwrap();
    let unit = h.unit(&p1());
    assert_eq!((unit.status, unit.cursor), (UnitStatus::Active, Some(-1)));
    assert!(h.client.sync_needed());
}

#[test]
fn a_revoked_fenced_record_purges_that_table_only_and_turning_active_rebootstraps() {
    let mut h = Harness::new();
    let a = h.client.subscribe(p1()).unwrap();
    let echo = vec![fenced("notes", EchoStatus::Active, &[("org_id", "o1")])];
    let pages = vec![
        h.rows("notes", &[&["n1", "p1", "o1", "x"]]),
        h.rows("tasks", &[&["t1", "p1", "a"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, echo.clone()),
        live(3, vec![]),
    ]));
    h.round(concat(vec![
        vec![
            start(
                &a,
                SubStatus::Active,
                false,
                vec![fenced("notes", EchoStatus::Revoked, &[])],
            ),
            end(3, None),
        ],
        live(3, vec![]),
    ]));
    assert!(h.ids("notes").is_empty());
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    assert_eq!(h.unit(&p1()).status, UnitStatus::Active);
    h.round(concat(vec![
        vec![start(&a, SubStatus::Active, false, echo), end(3, None)],
        live(3, vec![]),
    ]));
    let unit = h.unit(&p1());
    assert_eq!((unit.cursor, unit.seeded), (Some(-1), Vec::<String>::new()));
}

#[test]
fn the_first_page_clears_the_pair_scope_except_rows_an_owner_holds() {
    let mut h = Harness::new();
    h.client.subscribe(org()).unwrap();
    let pages = vec![h.rows("notes", &[&["n1", "p1", "o1", "x"]])];
    h.round(concat(vec![
        h.bootstrap(&org(), 2, pages, vec![]),
        live(2, vec![]),
    ]));
    h.client
        .conn
        .execute_batch(
            "INSERT INTO _syncular_base_notes VALUES('stale','p1','o2','s',1);
             INSERT INTO notes VALUES('stale','p1','o2','s',1);",
        )
        .unwrap();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 4, pages, vec![]),
        live(4, vec![]),
    ]));
    assert_eq!(h.ids("notes"), vec!["n1"]);
}

// -- §5.6 fail closed at the first-page clear -----------------------------------

#[test]
fn a_fenced_variable_without_a_local_mapping_fails_the_unit_and_keeps_its_rows() {
    let mut h = Harness::new();
    let a = h.client.subscribe(p1()).unwrap();
    h.client.subscribe(org()).unwrap();
    h.client
        .conn
        .execute_batch(
            "INSERT INTO _syncular_base_tasks VALUES('t0','p1','kept',1);
             INSERT INTO tasks VALUES('t0','p1','kept',1);",
        )
        .unwrap();
    let pages = vec![h.rows("tasks", &[&["t1", "p1", "a"]])];
    let org_pages = vec![h.rows("notes", &[&["n1", "p9", "o1", "x"]])];
    let report = h.round(concat(vec![
        h.bootstrap(
            &p1(),
            3,
            pages,
            vec![fenced("tasks", EchoStatus::Active, &[("region_id", "r1")])],
        ),
        h.bootstrap(&org(), 3, org_pages, vec![]),
        live(3, vec![]),
    ]));
    assert_eq!(report.failed, vec![a]);
    let unit = h.unit(&p1());
    assert_eq!(
        (unit.status, unit.reason_code.as_deref(), unit.cursor),
        (UnitStatus::Failed, Some("sync.scope_revoked"), Some(-1))
    );
    // Precision or nothing: the table is not cleared as an approximation.
    assert_eq!(h.ids("tasks"), vec!["t0"]);
    assert_eq!(h.ids("notes"), vec!["n1"]);
    assert_eq!(h.unit(&org()).cursor, None);
    // A failed unit is a configuration error: registering it again keeps it.
    h.client.subscribe(p1()).unwrap();
    assert_eq!(h.unit(&p1()).status, UnitStatus::Failed);
}

// -- §4.5 version guard ---------------------------------------------------------

#[test]
fn a_live_delete_of_the_old_scope_keeps_the_row_another_unit_holds_at_its_new_scope() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["x", "p1", "old"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 5, pages, vec![]),
        live(5, vec![]),
    ]));
    h.client.subscribe(p2()).unwrap();
    // Commit 8 moved x from p1 to p2 at version 2 (§2.2). P2's segment (pin
    // 9) holds x at p2, and the live section from R = 5 carries the delete
    // half tagged p1: the upsert half lies at or below P2's pin.
    let pages = vec![
        h.rows("notes", &[]),
        h.rows_at("tasks", 2, &[&["x", "p2", "moved"]]),
    ];
    let delete = h.commit(8, &[("tasks", Op::Delete, &["x", "p1", "old"], 2)]);
    h.round(concat(vec![
        h.bootstrap(&p2(), 9, pages, vec![]),
        live(9, vec![delete]),
    ]));
    assert_eq!(
        h.tasks(),
        vec![json!({"id": "x", "project_id": "p2", "title": "moved"})]
    );
    // A delete above the row's version applies.
    let delete = h.commit(10, &[("tasks", Op::Delete, &["x", "p2", ""], 3)]);
    h.round(live(10, vec![delete]));
    assert!(h.ids("tasks").is_empty());
}

#[test]
fn a_move_pair_keeps_the_upsert_in_either_change_order() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    h.client.subscribe(p2()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[&["x", "p1", "a"]])];
    let p2_pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    let first = h.commit(
        4,
        &[
            ("tasks", Op::Upsert, &["x", "p2", "b"], 2),
            ("tasks", Op::Delete, &["x", "p1", "a"], 2),
        ],
    );
    let second = h.commit(
        5,
        &[
            ("tasks", Op::Delete, &["x", "p2", "b"], 3),
            ("tasks", Op::Upsert, &["x", "p1", "c"], 3),
        ],
    );
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        h.bootstrap(&p2(), 3, p2_pages, vec![]),
        live(5, vec![first, second]),
    ]));
    assert_eq!(
        h.tasks(),
        vec![json!({"id": "x", "project_id": "p1", "title": "c"})]
    );
}

#[test]
fn a_lagging_units_older_segment_row_upsert_and_delete_leave_the_newer_row_in_place() {
    let mut h = Harness::new();
    h.client.subscribe(p2()).unwrap();
    // x was created at p1 (commit 4, version 1), moved to p2 (commit 8,
    // version 2) and edited (commit 9, version 3).
    let pages = vec![
        h.rows("notes", &[]),
        h.rows_at("tasks", 3, &[&["x", "p2", "c"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p2(), 9, pages, vec![]),
        live(9, vec![]),
    ]));
    h.client.subscribe(p1()).unwrap();
    // P1's bootstrap pinned at 3 and served x from an earlier page; its scan
    // from 3 re-delivers the history tagged p1. Applied unconditionally it
    // would rewind x to p1 and then delete it.
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[&["x", "p1", "a"]])];
    let created = h.commit(4, &[("tasks", Op::Upsert, &["x", "p1", "a"], 1)]);
    let moved = h.commit(8, &[("tasks", Op::Delete, &["x", "p1", "a"], 2)]);
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(9, vec![created, moved]),
    ]));
    assert_eq!(
        h.tasks(),
        vec![json!({"id": "x", "project_id": "p2", "title": "c"})]
    );
}

#[test]
fn an_older_upsert_of_a_deleted_row_returns_until_the_same_scan_removes_it_again() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![
        h.rows("notes", &[&["n", "p1", "o1", "a"]]),
        h.rows("tasks", &[]),
    ];
    let delete = h.commit(6, &[("notes", Op::Delete, &["n", "p1", "o1", "a"], 2)]);
    h.round(concat(vec![
        h.bootstrap(&p1(), 5, pages, vec![]),
        live(6, vec![delete.clone()]),
    ]));
    assert!(h.ids("notes").is_empty());
    // The org unit's scan starts at its pin 3 and is cut at 4: it re-delivers
    // the insert the replica already saw deleted.
    h.client.subscribe(org()).unwrap();
    let pages = vec![h.rows("notes", &[])];
    let insert = h.commit(4, &[("notes", Op::Upsert, &["n", "p1", "o1", "a"], 1)]);
    h.round(concat(vec![
        h.bootstrap(&org(), 3, pages, vec![]),
        live(4, vec![insert]),
    ]));
    assert_eq!(h.ids("notes"), vec!["n"]);
    h.round(live(6, vec![delete]));
    assert!(h.ids("notes").is_empty());
}

#[test]
fn a_skipped_change_leaves_the_optimistic_overlay_and_its_rollback_base_intact() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![
        h.rows("notes", &[]),
        h.rows_at("tasks", 3, &[&["x", "p1", "base"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    h.client.connect_realtime(&mut h.transport).unwrap();
    let pending = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "x"), ("project_id", "p1"), ("title", "mine")],
        )])
        .unwrap();
    // An older version arrives while the commit is pending: the overlay and
    // the base the rollback restores stay as they were.
    let stale = h.commit(4, &[("tasks", Op::Upsert, &["x", "p1", "stale"], 2)]);
    h.client
        .on_realtime_binary(&mut h.transport, &response(live(4, vec![stale])));
    assert_eq!(
        h.tasks(),
        vec![json!({"id": "x", "project_id": "p1", "title": "mine"})]
    );
    h.client.disconnect_realtime(&mut h.transport);
    h.round(concat(vec![
        vec![rejected(&pending, "app.refused")],
        live(4, vec![]),
    ]));
    assert_eq!(
        h.tasks(),
        vec![json!({"id": "x", "project_id": "p1", "title": "base"})]
    );
}

// -- §4.8 windows as sets of units ----------------------------------------------

fn project_window() -> WindowBase {
    WindowBase {
        variable: "project_id".into(),
        fixed_scopes: UnitScopes::new(),
    }
}

#[test]
fn a_window_and_an_explicit_subscribe_share_one_unit_and_the_last_release_evicts_it() {
    let mut h = Harness::new();
    let base = project_window();
    h.client
        .set_window(&base, &["p1".into(), "p2".into()])
        .unwrap();
    let ids: Vec<String> = h
        .client
        .units()
        .unwrap()
        .into_iter()
        .map(|unit| unit.id)
        .collect();
    assert_eq!(ids, vec![id_of(&p1()), id_of(&p2())]);
    assert_eq!(
        h.client.window_state(&base).unwrap(),
        WindowState {
            units: vec!["p1".into(), "p2".into()],
            pending: vec!["p1".into(), "p2".into()],
            revoked: vec![],
        }
    );
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[&["t1", "p1", "a"]])];
    let p2_pages = vec![h.rows("notes", &[]), h.rows("tasks", &[&["t2", "p2", "b"]])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        h.bootstrap(&p2(), 3, p2_pages, vec![]),
        live(3, vec![]),
    ]));
    assert!(h.client.window_state(&base).unwrap().pending.is_empty());
    h.client.subscribe(p1()).unwrap();
    h.client.set_window(&base, &[]).unwrap();
    // P1 stays: the explicit reference holds it. P2 left and was evicted.
    let ids: Vec<String> = h
        .client
        .units()
        .unwrap()
        .into_iter()
        .map(|unit| unit.id)
        .collect();
    assert_eq!(ids, vec![id_of(&p1())]);
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    h.round(live(3, vec![]));
    assert_eq!(units_of(h.last()), vec![scope_pairs(&p1())]);
    // Releasing the explicit reference unregisters without evicting.
    h.client.unsubscribe(&id_of(&p1())).unwrap();
    assert!(h.client.units().unwrap().is_empty());
    assert_eq!(h.ids("tasks"), vec!["t1"]);
}

#[test]
fn a_widen_registers_all_its_values_in_one_transaction() {
    let mut h = Harness::new();
    let base = project_window();
    let values: Vec<String> = ["p1", "p2", "p3", "p4"].map(String::from).to_vec();
    h.client.drain_change_batches();
    h.client.set_window(&base, &values).unwrap();
    assert_eq!(h.client.drain_change_batches().len(), 1);
    assert_eq!(h.client.window_state(&base).unwrap().units, values);
}

#[test]
fn a_widen_that_fails_at_one_value_registers_none_of_them_and_the_same_call_converges() {
    let mut h = Harness::new();
    let base = project_window();
    let values: Vec<String> = ["p1", "p2", "p3", "p4"].map(String::from).to_vec();
    let held = |h: &Harness| -> Vec<String> {
        let mut held: Vec<String> = h
            .client
            .units()
            .unwrap()
            .into_iter()
            .map(|unit| unit.scopes["project_id"].clone())
            .collect();
        held.sort();
        held
    };
    h.client
        .conn
        .execute_batch(
            "CREATE TRIGGER fail_p3 BEFORE INSERT ON _syncular_windows WHEN new.unit = 'p3'
             BEGIN SELECT RAISE(ABORT, 'widen failed'); END",
        )
        .unwrap();
    let error = h.client.set_window(&base, &values).unwrap_err();
    assert!(error.contains("widen failed"), "{error}");
    assert!(h.client.window_state(&base).unwrap().units.is_empty());
    assert!(held(&h).is_empty());
    h.client.conn.execute_batch("DROP TRIGGER fail_p3").unwrap();
    h.client.set_window(&base, &values).unwrap();
    assert_eq!(h.client.window_state(&base).unwrap().units, values);
    assert_eq!(held(&h), values);
}

#[test]
fn e1_a_pinned_row_survives_the_eviction_and_leaves_when_its_commit_drains() {
    let mut h = Harness::new();
    let base = project_window();
    h.client.set_window(&base, &["p1".into()]).unwrap();
    let pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["t1", "p1", "a"], &["t2", "p1", "b"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    let pending = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "t1"), ("project_id", "p1"), ("title", "mine")],
        )])
        .unwrap();
    h.client.set_window(&base, &[]).unwrap();
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    h.round(vec![
        applied(&pending, 4),
        Frame::LiveStart {
            status: LiveStatus::Active,
            reason_code: String::new(),
        },
        Frame::LiveEnd {
            through_seq: -1,
            echo_digest: None,
        },
    ]);
    assert!(h.ids("tasks").is_empty());
}

#[test]
fn a_deferred_eviction_chunk_keeps_the_pages_a_bootstrapping_unit_already_applied() {
    let mut h = Harness::new();
    let base = project_window();
    h.client.set_window(&base, &["p1".into()]).unwrap();
    let pages = vec![
        h.rows("notes", &[&["n1", "p1", "o1", "a"]]),
        h.rows("tasks", &[]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    let pending = h
        .client
        .mutate(vec![upsert(
            "notes",
            &[
                ("id", "n1"),
                ("project_id", "p1"),
                ("org_id", "o1"),
                ("body", "mine"),
            ],
        )])
        .unwrap();
    // n1 is pinned, so the eviction of p1 stays pending.
    h.client.set_window(&base, &[]).unwrap();
    assert_eq!(h.ids("notes"), vec!["n1"]);
    h.client.subscribe(org()).unwrap();
    // The push drains n1's pin in the same round in which the org unit's
    // first page delivers n1 and n2; its bootstrap is not complete yet.
    let page = h.rows_at(
        "notes",
        2,
        &[&["n1", "p1", "o1", "mine"], &["n2", "p1", "o1", "b"]],
    );
    h.round(concat(vec![
        vec![
            applied(&pending, 4),
            start(&id_of(&org()), SubStatus::Active, true, vec![]),
            page,
            end(4, Some(r#"{"tableIndex":0,"rowCursor":"n2"}"#)),
        ],
        live(4, vec![]),
    ]));
    assert_eq!(h.ids("notes"), vec!["n1", "n2"]);
}

#[test]
fn releasing_a_window_unit_keeps_the_prepared_round() {
    // §4.4: the released unit's section is skipped; the round completes.
    let mut h = Harness::new();
    h.client
        .set_window(&project_window(), &["p1".into()])
        .unwrap();
    h.client.active_round = Some((uuid::Uuid::nil(), 0, 1));
    h.client.set_window(&project_window(), &[]).unwrap();
    assert_eq!(h.client.active_round, Some((uuid::Uuid::nil(), 0, 1)));
}

#[test]
fn unsubscribing_keeps_the_prepared_round() {
    // §4.4: the released unit's section is skipped; the round completes.
    let mut h = Harness::new();
    let id = h.client.subscribe(p1()).unwrap();
    h.client.active_round = Some((uuid::Uuid::nil(), 0, 1));
    h.client.unsubscribe(&id).unwrap();
    assert_eq!(h.client.active_round, Some((uuid::Uuid::nil(), 0, 1)));
}

// -- §6.3.2 push sequence -------------------------------------------------------

#[test]
fn commits_carry_the_outbox_sequence_and_commit_expired_is_a_rejection() {
    let mut h = Harness::new();
    let first = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "t1"), ("project_id", "p1"), ("title", "a")],
        )])
        .unwrap();
    let second = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "t2"), ("project_id", "p1"), ("title", "b")],
        )])
        .unwrap();
    let report = h.round(concat(vec![
        vec![rejected(&first, "sync.commit_expired"), applied(&second, 1)],
        live(1, vec![]),
    ]));
    let sequences: Vec<i64> = h
        .last()
        .iter()
        .filter_map(|frame| match frame {
            Frame::PushCommit { client_seq, .. } => Some(*client_seq),
            _ => None,
        })
        .collect();
    assert_eq!(sequences, vec![1, 2]);
    assert_eq!(report.rejected, vec![first.clone()]);
    assert!(h.client.pending_commit_ids().is_empty());
    assert_eq!(
        h.client
            .commit_outcome(&first)
            .unwrap()
            .map(|outcome| outcome.status),
        Some(CommitOutcomeStatus::Rejected)
    );
    assert_eq!(h.ids("tasks"), vec!["t2"]);
}

// -- §8.2 deltas ----------------------------------------------------------------

#[test]
fn a_delta_applies_like_a_live_section_advances_the_replica_cursor_and_acks_it() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    h.client.connect_realtime(&mut h.transport).unwrap();
    h.transport.sent.clear();
    let insert = h.commit(4, &[("tasks", Op::Upsert, &["t1", "p1", "a"], 2)]);
    h.client
        .on_realtime_binary(&mut h.transport, &response(live(4, vec![insert])));
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    assert_eq!(h.client.diagnostics_snapshot().unwrap().replica_cursor, 4);
    assert_eq!(
        h.transport.sent,
        vec![r#"{"type":"ack","cursor":4}"#.to_owned()]
    );
    // A duplicate at or below the replica cursor is skipped, not a drop.
    let delete = h.commit(4, &[("tasks", Op::Delete, &["t1", "p1", ""], 3)]);
    h.client
        .on_realtime_binary(&mut h.transport, &response(live(4, vec![delete])));
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    assert!(!h.client.sync_needed());
}

#[test]
fn a_delta_whose_resp_header_carries_a_schema_floor_records_it_and_applies_nothing() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    h.client.connect_realtime(&mut h.transport).unwrap();
    h.transport.sent.clear();
    h.client.sync_needed = false;
    // RESP_HEADER {required 3, latest 3, logEpoch e1}, LIVE_START active,
    // LIVE_END throughSeq 4; the TS client test applies the same bytes.
    let hex = "5353503204000200101100000001030000000103000000020000006531001c0500000001000000001d0c0000000400000000000000000000000000000000";
    let bytes: Vec<u8> = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect();
    h.client.on_realtime_binary(&mut h.transport, &bytes);
    assert_eq!(
        h.client.schema_floor(),
        Some(&SchemaFloor {
            required_schema_version: Some(3),
            latest_schema_version: Some(3),
        })
    );
    assert_eq!(h.client.diagnostics_snapshot().unwrap().replica_cursor, 3);
    assert!(h.transport.sent.is_empty());
    assert!(!h.client.sync_needed());
}

#[test]
fn a_delta_while_no_unit_is_live_is_a_drop() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    h.client.connect_realtime(&mut h.transport).unwrap();
    h.client.sync_needed = false;
    let insert = h.commit(4, &[("tasks", Op::Upsert, &["t1", "p1", "a"], 2)]);
    h.client
        .on_realtime_binary(&mut h.transport, &response(live(4, vec![insert])));
    assert!(h.ids("tasks").is_empty());
    assert!(h.client.sync_needed());
}

// -- §7.6 diagnostics -----------------------------------------------------------

#[test]
fn units_appear_as_counts_and_reason_codes_never_ids() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    h.client.subscribe(p2()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        vec![
            start(&id_of(&p2()), SubStatus::Revoked, false, vec![]),
            end(-1, None),
        ],
        live(3, vec![]),
    ]));
    let snapshot = h.client.diagnostics_snapshot().unwrap();
    assert_eq!(snapshot.version, 2);
    assert_eq!(
        serde_json::to_value(&snapshot.units).unwrap(),
        json!({"bootstrapping": 0, "complete": 1, "reset": 0, "revoked": 1, "failed": 0,
            "reasonCodes": ["sync.scope_revoked"]})
    );
    assert_eq!(snapshot.active_units, 1);
    assert_eq!(snapshot.replica_cursor, 3);
    assert!(!serde_json::to_string(&snapshot)
        .unwrap()
        .contains(&id_of(&p1())));
}

// -- Rust-side bindings of the same rules ---------------------------------------

#[test]
fn integer_scope_columns_and_keys_bind_by_their_declared_type() {
    let schema = json!({"version": 1, "tables": [{"name": "counts", "primaryKey": "id",
        "columns": [{"name": "id", "type": "integer", "nullable": false},
                    {"name": "project_id", "type": "integer", "nullable": false}],
        "scopes": [{"pattern": "project:{project_id}"}]}]});
    let client = SyncClient::new("ints".into(), &schema, ClientLimits::default()).unwrap();
    client
        .conn
        .execute_batch(
            "INSERT INTO _syncular_base_counts VALUES (1,7,1), (2,7,1), (3,8,1), (4,8,1);
             INSERT INTO counts VALUES (1,7,1), (2,7,1), (3,8,1), (4,8,1);",
        )
        .unwrap();
    let seven = vec![("project_id".to_owned(), vec!["7".to_owned()])];
    assert!(client.scoped_rows_exist("counts", &seven, &[]).unwrap());
    assert!(!client
        .scoped_rows_exist(
            "counts",
            &[("project_id".to_owned(), vec!["07".to_owned()])],
            &[]
        )
        .unwrap());
    let pinned = HashSet::from(["3".to_owned()]);
    let (remaining, deferred) = client
        .evict_scope_rows(
            "counts",
            &[("project_id".to_owned(), vec!["8".to_owned()])],
            &[],
            &pinned,
        )
        .unwrap();
    assert!(!remaining && deferred);
    let ids: Vec<i64> = client
        .query("SELECT id FROM counts ORDER BY id", &[])
        .unwrap()
        .into_iter()
        .map(|row| row["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, vec![1, 2, 3]);
}

#[test]
fn a_scoped_delete_excludes_thousands_of_owners_in_one_bounded_statement() {
    let schema = json!({"version": 1, "tables": [{"name": "codes", "primaryKey": "id",
        "columns": [{"name": "id", "type": "string", "nullable": false},
                    {"name": "org_id", "type": "string", "nullable": false},
                    {"name": "rank", "type": "integer", "nullable": false}],
        "scopes": [{"pattern": "org:{org_id}"}, {"pattern": "rank:{rank}", "column": "rank"}]}]});
    let mut client = SyncClient::new("owners".into(), &schema, ClientLimits::default()).unwrap();
    let rows = "('r1','o1',1,1), ('r2','o2',2,1), ('r3','o3',3,1), ('r4','o1',4,1)";
    client
        .conn
        .execute_batch(&format!(
            "INSERT INTO _syncular_base_codes VALUES {rows}; INSERT INTO codes VALUES {rows};"
        ))
        .unwrap();
    let scope = |pairs: &[(&str, String)]| -> Vec<(String, Vec<String>)> {
        pairs
            .iter()
            .map(|(variable, value)| ((*variable).to_owned(), vec![value.clone()]))
            .collect()
    };
    let owners: Vec<_> = (0..3_000)
        .map(|i| scope(&[("org_id", format!("x{i}"))]))
        .chain((0..2_000).map(|i| scope(&[("org_id", "zz".to_owned()), ("rank", i.to_string())])))
        .chain((0..2_000).map(|i| scope(&[("rank", (i + 9).to_string())])))
        .chain([
            scope(&[("org_id", "o2".to_owned())]),
            scope(&[("rank", "4".to_owned()), ("org_id", "o1".to_owned())]),
        ])
        .collect();
    let effective = vec![(
        "rank".to_owned(),
        ["1", "2", "3", "4"].map(str::to_owned).to_vec(),
    )];
    assert!(client
        .purge_scope_rows("codes", &effective, &owners)
        .unwrap());
    for table in ["codes", "_syncular_base_codes"] {
        let ids: Vec<String> = client
            .query(&format!("SELECT id FROM {table} ORDER BY id"), &[])
            .unwrap()
            .into_iter()
            .map(|row| row["id"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids, ["r2", "r4"]);
    }
}

#[test]
fn a_revocation_keeps_pending_commits_another_unit_covers() {
    let mut h = Harness::new();
    let a = h.client.subscribe(p1()).unwrap();
    h.client.subscribe(org()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    let org_pages = vec![h.rows("notes", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        h.bootstrap(&org(), 3, org_pages, vec![]),
        live(3, vec![]),
    ]));
    let covered = h
        .client
        .mutate(vec![upsert(
            "notes",
            &[
                ("id", "n1"),
                ("project_id", "p1"),
                ("org_id", "o1"),
                ("body", "kept"),
            ],
        )])
        .unwrap();
    let doomed = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "t1"), ("project_id", "p1"), ("title", "gone")],
        )])
        .unwrap();
    h.client.limits.max_push_commits_per_request = Some(0);
    let mut transport = Script::default();
    transport.replies.push_back(response(concat(vec![
        vec![start(&a, SubStatus::Revoked, false, vec![]), end(3, None)],
        live(3, vec![]),
    ])));
    assert!(matches!(h.client.sync(&mut transport), SyncOutcome::Ok(_)));
    assert_eq!(h.client.pending_commit_ids(), vec![covered]);
    assert_eq!(
        h.client
            .commit_outcome(&doomed)
            .unwrap()
            .map(|outcome| outcome.status),
        Some(CommitOutcomeStatus::Rejected)
    );
}

// -- §9 upgrade of a version 3 replica ------------------------------------------

/// A replica in the 0.59.0 local layout: the version 4 build's rows and outbox
/// with the version 3 registration tables and no outbox identity.
fn legacy_replica(eviction_scopes: &str) -> String {
    let path = std::env::temp_dir()
        .join(format!("syncular-v3-{}.db", uuid::Uuid::new_v4()))
        .to_string_lossy()
        .into_owned();
    let mut client = SyncClient::open_path(
        "units-client".into(),
        &schema(),
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    client
        .conn
        .execute_batch(
            "INSERT INTO _syncular_base_tasks VALUES('t1','p1','kept',3),('t9','p9','pinned',1);
             INSERT INTO tasks VALUES('t1','p1','kept',3),('t9','p9','pinned',1);",
        )
        .unwrap();
    client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "t9"), ("project_id", "p9"), ("title", "pinned")],
        )])
        .unwrap();
    drop(client);
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(&format!(
        "DROP TABLE _syncular_units;
         DROP TABLE _syncular_pending_evictions;
         DELETE FROM _syncular_meta WHERE key = 'outboxId';
         INSERT INTO _syncular_meta VALUES('logEpoch','e1');
         CREATE TABLE _syncular_subscriptions (
           id TEXT PRIMARY KEY, tbl TEXT NOT NULL, state_json TEXT NOT NULL);
         CREATE TABLE _syncular_window_pending_evict (
           sub_id TEXT PRIMARY KEY, tbl TEXT NOT NULL, effective_scopes TEXT NOT NULL);
         INSERT INTO _syncular_subscriptions VALUES('s1','tasks',
           '{{\"requested\":{{\"project_id\":[\"p1\",\"p2\"]}},\"cursor\":42,\"status\":\"active\"}}');
         INSERT INTO _syncular_windows VALUES('tasks' || char(0) || 'project_id' || char(0) || '{{}}','p9','w:tasks:1');
         INSERT INTO _syncular_window_pending_evict VALUES('w:tasks:1','tasks','{eviction_scopes}');"
    ))
    .unwrap();
    path
}

#[test]
fn a_version_3_replica_keeps_outbox_and_rows_drops_its_subscriptions_and_registers_units_fresh() {
    let path = legacy_replica(r#"{"project_id":["p9"]}"#);
    let client = SyncClient::open_path(
        "units-client".into(),
        &schema(),
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    let mut h = Harness::over(client);
    let pending = h.client.pending_commit_ids();
    assert_eq!(pending.len(), 1);
    assert_eq!(h.ids("tasks"), vec!["t1", "t9"]);
    assert!(h.client.units().unwrap().is_empty());
    let names: Vec<String> = h
        .client
        .query(
            "SELECT name FROM sqlite_master WHERE name LIKE '_syncular_%' ORDER BY name",
            &[],
        )
        .unwrap()
        .into_iter()
        .map(|row| row["name"].as_str().unwrap().to_owned())
        .collect();
    assert!(!names.contains(&"_syncular_subscriptions".to_owned()));
    assert!(!names.contains(&"_syncular_window_pending_evict".to_owned()));
    assert_eq!(
        h.client.load_pending_evictions().unwrap(),
        vec![(
            "w:tasks:1".to_owned(),
            "tasks".to_owned(),
            vec![("project_id".to_owned(), vec!["p9".to_owned()])]
        )]
    );
    assert_eq!(
        h.client
            .conn
            .query_row("SELECT count(*) FROM _syncular_windows", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
    h.client.subscribe(p1()).unwrap();
    let pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["t1", "p1", "fresh"]]),
    ];
    h.round(concat(vec![
        vec![applied(&pending[0], 50)],
        h.bootstrap(&p1(), 50, pages, vec![]),
        live(50, vec![]),
    ]));
    let request = h.last().to_vec();
    assert!(matches!(
        request.first(),
        Some(Frame::ReqHeader {
            outbox_id: Some(_),
            ..
        })
    ));
    assert!(request
        .iter()
        .any(|frame| matches!(frame, Frame::PushCommit { client_seq: 1, .. })));
    assert_eq!(pull_of(&request).0, -1);
    assert_eq!(units_of(&request), vec![scope_pairs(&p1())]);
    // The carried eviction finished once the pinning commit drained.
    let rows: Vec<Value> = h
        .client
        .query("SELECT id, title FROM tasks ORDER BY id", &[])
        .unwrap()
        .into_iter()
        .map(Value::Object)
        .collect();
    assert_eq!(rows, vec![json!({"id": "t1", "title": "fresh"})]);
    drop(h);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn a_version_3_pending_eviction_that_cannot_be_carried_fails_loudly_before_any_write() {
    let path = legacy_replica("not json");
    let error = SyncClient::open_path(
        "units-client".into(),
        &schema(),
        ClientLimits::default(),
        &path,
    )
    .err()
    .expect("the upgrade refuses");
    assert!(
        error.to_string().starts_with("sync.local_corrupt"),
        "{error}"
    );
    let conn = Connection::open(&path).unwrap();
    let kept: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = '_syncular_subscriptions')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(kept);
    drop(conn);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn a_restart_drains_an_interrupted_eviction_before_any_read_or_round() {
    for preflight in [false, true] {
        let path = std::env::temp_dir()
            .join(format!(
                "syncular-restart-evict-{}.db",
                uuid::Uuid::new_v4()
            ))
            .to_string_lossy()
            .into_owned();
        let mut client = SyncClient::open_path(
            "units-client".into(),
            &schema(),
            ClientLimits::default(),
            &path,
        )
        .unwrap();
        // The durable state a crash leaves after a release committed its first
        // eviction chunk: no unit holds p2, its rows wait in the registry.
        client
            .conn
            .execute_batch(
                r#"INSERT INTO tasks(id, project_id, title, _syncular_version) VALUES ('t1','p1','a',1), ('t2','p2','b',1);
                   INSERT INTO _syncular_pending_evictions(unit_id, tbl, effective_scopes)
                     VALUES ('gone-p2', 'tasks', '{"project_id":["p2"]}');"#,
            )
            .unwrap();
        if preflight {
            client.begin_security_preflight().unwrap();
        }
        drop(client);
        let mut client = SyncClient::open_path(
            "units-client".into(),
            &schema(),
            ClientLimits::default(),
            &path,
        )
        .unwrap();
        let stored = |client: &SyncClient| {
            client
                .conn
                .prepare("SELECT id FROM tasks ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .map(Result::unwrap)
                .collect::<Vec<_>>()
        };
        if preflight {
            assert_eq!(stored(&client), vec!["t1", "t2"]);
            client
                .activate_security(crate::values::EncryptionConfig::default())
                .unwrap();
        }
        assert_eq!(stored(&client), vec!["t1"]);
        assert!(client.load_pending_evictions().unwrap().is_empty());
        drop(client);
        std::fs::remove_file(path).unwrap();
    }
}

#[test]
fn a_scope_changing_bump_deletes_the_pending_evictions_of_the_changed_table() {
    let path = std::env::temp_dir()
        .join(format!(
            "syncular-bump-evictions-{}.db",
            uuid::Uuid::new_v4()
        ))
        .to_string_lossy()
        .into_owned();
    let mut client = SyncClient::open_path(
        "units-client".into(),
        &schema(),
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    client
        .conn
        .execute_batch(
            r#"INSERT INTO _syncular_pending_evictions(unit_id, tbl, effective_scopes) VALUES
                 ('gone-tasks', 'tasks', '{"project_id":["p1"]}'),
                 ('gone-notes', 'notes', '{"org_id":["o1"]}');"#,
        )
        .unwrap();
    // A replica reopened in preflight keeps its pending evictions until
    // activation, so the registry shows what the bump kept.
    client.begin_security_preflight().unwrap();
    drop(client);
    // §7.4.3: `tasks` changes its prefix; `notes` keeps every declaration.
    let mut bumped = schema();
    bumped["version"] = json!(2);
    bumped["tables"][0]["scopes"] = json!([{"pattern": "proj:{project_id}"}]);
    let client = SyncClient::open_path(
        "units-client".into(),
        &bumped,
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    assert_eq!(
        client.load_pending_evictions().unwrap(),
        vec![(
            "gone-notes".to_owned(),
            "notes".to_owned(),
            vec![("org_id".to_owned(), vec!["o1".to_owned()])]
        )]
    );
    drop(client);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn acknowledged_intent_of_named_rows_reads_through_the_row_index() {
    let h = Harness::new();
    let plan: Vec<String> = h
        .client
        .conn
        .prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            super::overlay::ACKED_ROWS_BY_ROW
        ))
        .unwrap()
        .query_map(rusqlite::params![None::<String>, None::<String>], |row| {
            row.get::<_, String>(3)
        })
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(
        plan.iter()
            .any(|step| step.contains("USING INDEX _syncular_acked_rows_row (tbl=? AND id=?)")),
        "{plan:?}"
    );
}

#[test]
fn a_section_boundary_ends_the_previous_payload_without_inventing_totals() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    h.client.subscribe(p2()).unwrap();
    let seen = Arc::new(std::sync::Mutex::new(Vec::<crate::SyncProgress>::new()));
    let sink = seen.clone();
    let _subscription = h
        .client
        .progress()
        .subscribe(move |progress| sink.lock().unwrap().push(progress.clone()));
    let pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["t1", "p1", "a"], &["t2", "p1", "b"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        vec![
            start(&id_of(&p2()), SubStatus::Active, false, vec![]),
            end(3, None),
        ],
        live(3, vec![]),
    ]));
    let seen = seen.lock().unwrap();
    let p2_id = id_of(&p2());
    let boundary = seen
        .iter()
        .position(|p| {
            p.unit_id.as_deref() == Some(p2_id.as_str())
                && p.table.is_none()
                && p.rows_total.is_none()
        })
        .expect("a p2 section boundary");
    assert!(seen[..boundary].iter().any(|p| p.rows_total == Some(2)));
    let at = &seen[boundary];
    assert_eq!(at.state, crate::ProgressState::Running);
    assert_eq!(at.phase, crate::ProgressPhase::Import);
    assert_eq!((at.bytes_received, at.rows_processed), (0, 0));
    assert!(at.segment_id.is_none() && at.bytes_total.is_none());
    let ended = seen[boundary + 1..]
        .iter()
        .find(|p| p.unit_id.is_none())
        .expect("the p2 section end");
    assert_eq!(ended.state, crate::ProgressState::Running);
    assert!(ended.table.is_none() && ended.rows_total.is_none());
    let last = seen.last().unwrap();
    assert_eq!(last.state, crate::ProgressState::Complete);
    assert!(last.unit_id.is_none());
}

/// §7.4.3: the fixture schema at `version` with optional table generations.
fn generated(version: i32, tasks: Option<&str>, notes: Option<&str>) -> Value {
    let mut schema = schema();
    schema["version"] = json!(version);
    schema["tables"][1]["localProjections"] = json!([{"name": "notes_fts", "generation": "1",
        "columns": [{"name": "body", "declaredType": "string", "source": "body"}],
        "fts": {"tokenize": "unicode61", "columns": ["body"]}}]);
    if let Some(generation) = tasks {
        schema["tables"][0]["generation"] = json!(generation);
    }
    if let Some(generation) = notes {
        schema["tables"][1]["generation"] = json!(generation);
    }
    schema
}

fn generation_db(name: &str) -> String {
    std::env::temp_dir()
        .join(format!("syncular-{name}-{}.db", uuid::Uuid::new_v4()))
        .to_string_lossy()
        .into_owned()
}

/// Bootstraps the notes-only unit `org` and the tasks+notes unit `p1` at pin 3
/// under `schema`, leaves one pending notes write, and closes the replica.
fn synced_replica(path: &str, schema: &Value) -> String {
    let client =
        SyncClient::open_path("units-client".into(), schema, ClientLimits::default(), path)
            .unwrap();
    let mut h = Harness::over(client);
    h.client.subscribe(org()).unwrap();
    h.client.subscribe(p1()).unwrap();
    let note = h.rows("notes", &[&["n1", "p1", "o1", "a"]]);
    let pages = vec![
        h.rows("notes", &[&["n1", "p1", "o1", "a"]]),
        h.rows("tasks", &[&["t1", "p1", "a"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&org(), 3, vec![note], vec![]),
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    h.client
        .mutate(vec![upsert(
            "notes",
            &[
                ("id", "n2"),
                ("project_id", "p1"),
                ("org_id", "o1"),
                ("body", "mine"),
            ],
        )])
        .unwrap()
}

fn base_ids(client: &SyncClient, table: &str) -> Vec<String> {
    client
        .conn
        .prepare(&format!(
            "SELECT id FROM _syncular_base_{table} ORDER BY id"
        ))
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

#[test]
fn a_bump_keeps_a_table_with_an_unchanged_generation_and_the_units_covering_only_it() {
    let path = generation_db("keep-generation");
    let pending = synced_replica(&path, &generated(1, Some("t1"), Some("n1")));
    // §7.4.3: `notes` keeps its generation; `tasks` changes it.
    let client = SyncClient::open_path(
        "units-client".into(),
        &generated(2, Some("t2"), Some("n1")),
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    let mut h = Harness::over(client);
    // §7.4.5: the kept table is readable, so the reset reports it beside
    // `upgrading` and availability stays ready.
    let status = h.client.status_snapshot();
    assert!(status.upgrading && status.upgrade_kept_tables);
    assert_eq!(
        h.ids("notes"),
        vec!["n1", "n2"],
        "the pending write stays visible"
    );
    assert_eq!(base_ids(&h.client, "notes"), vec!["n1"]);
    assert!(h.ids("tasks").is_empty());
    assert!(base_ids(&h.client, "tasks").is_empty());
    let matches: i64 = h
        .client
        .conn
        .query_row(
            "SELECT COUNT(*) FROM notes_fts WHERE notes_fts MATCH 'mine'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(
        matches, 1,
        "the kept FTS projection still indexes the overlay"
    );
    let kept = h.unit(&org());
    assert_eq!(kept.cursor, None, "the notes-only unit stays live");
    assert_eq!(
        h.unit(&p1()).cursor,
        Some(-1),
        "a unit covering tasks resets"
    );
    assert_eq!(
        h.unit(&p1()).restriction,
        Some(UnitRestriction {
            cursor: 3,
            tables: vec!["tasks".to_owned()],
        }),
        "it keeps its notes rows and bootstraps tasks only"
    );
    assert_eq!(replica_cursor(&h.client.conn).unwrap(), 3);
    assert_eq!(
        h.client.get_meta(TABLE_GENERATIONS_KEY).unwrap().as_deref(),
        Some(r#"{"notes":"n1","tasks":"t2"}"#)
    );

    let note = h.rows("notes", &[&["n1", "p1", "o1", "a"]]);
    let task = h.rows("tasks", &[&["t1", "p1", "a"]]);
    let pushed = h.commit(4, &[("notes", Op::Upsert, &["n2", "p1", "o1", "mine"], 1)]);
    h.round(concat(vec![
        vec![applied(&pending, 4)],
        h.bootstrap(&p1(), 4, vec![note, task], vec![]),
        live(4, vec![pushed]),
    ]));
    let request = h.last();
    assert!(request.iter().any(|frame| matches!(
        frame,
        Frame::PushCommit { client_commit_id, .. } if client_commit_id == &pending
    )));
    // The kept unit is live (no PROGRESS) under the kept replica cursor; only
    // the reset unit bootstraps, and the list travels again.
    assert_eq!(progress_of(request), vec![(id_of(&p1()), -1, None)]);
    let (cursor, _, echo_digest) = pull_of(request);
    assert_eq!(restricts_of(request).len(), 1);
    assert_eq!(cursor, 3);
    assert_eq!(echo_digest, None);
    assert_eq!(units_of(request).len(), 2);
    assert_eq!(h.ids("notes"), vec!["n1", "n2"]);
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    assert!(h.client.pending_commit_ids().is_empty());
    // §5.6: the notes first page is a whole bootstrap from a server that
    // predates RESTRICT; it ends the restriction.
    assert_eq!(h.unit(&p1()).restriction, None);
    let status = h.client.status_snapshot();
    assert!(!status.upgrading && !status.upgrade_kept_tables);
    drop(h);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn a_bump_without_generations_resets_every_table_and_unit() {
    for (old, new) in [
        (generated(1, None, None), generated(2, None, None)),
        (
            generated(1, None, None),
            generated(2, Some("t1"), Some("n1")),
        ),
        (
            generated(1, Some("t1"), Some("n1")),
            generated(2, None, None),
        ),
    ] {
        let path = generation_db("no-generation");
        synced_replica(&path, &old);
        let client =
            SyncClient::open_path("units-client".into(), &new, ClientLimits::default(), &path)
                .unwrap();
        let h = Harness::over(client);
        let status = h.client.status_snapshot();
        assert!(status.upgrading && !status.upgrade_kept_tables);
        assert_eq!(
            h.ids("notes"),
            vec!["n2"],
            "only the outbox overlay remains"
        );
        assert!(base_ids(&h.client, "notes").is_empty());
        assert!(h.ids("tasks").is_empty());
        assert_eq!(h.unit(&org()).cursor, Some(-1));
        assert_eq!(h.unit(&p1()).cursor, Some(-1));
        assert_eq!(replica_cursor(&h.client.conn).unwrap(), -1);
        drop(h);
        std::fs::remove_file(path).unwrap();
    }
}

#[test]
fn a_bump_keeps_every_unit_when_every_generation_is_unchanged() {
    let path = generation_db("keep-all");
    synced_replica(&path, &generated(1, Some("t1"), Some("n1")));
    let client = SyncClient::open_path(
        "units-client".into(),
        &generated(2, Some("t1"), Some("n1")),
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    let h = Harness::over(client);
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    assert_eq!(h.unit(&org()).cursor, None);
    assert_eq!(h.unit(&p1()).cursor, None);
    assert_eq!(replica_cursor(&h.client.conn).unwrap(), 3);
    drop(h);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn a_corrupt_generation_record_refuses_the_bump_before_mutation() {
    let path = generation_db("corrupt-generation");
    synced_replica(&path, &generated(1, Some("t1"), Some("n1")));
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute(
            "UPDATE _syncular_meta SET value='[1]' WHERE key='localTableGenerations'",
            [],
        )
        .unwrap();
    }
    let error = SyncClient::open_path(
        "units-client".into(),
        &generated(2, Some("t2"), Some("n1")),
        ClientLimits::default(),
        &path,
    )
    .err()
    .expect("a corrupt generation record refuses the bump");
    assert!(
        error.to_string().starts_with("sync.local_corrupt"),
        "{error}"
    );
    let client = SyncClient::open_path(
        "units-client".into(),
        &generated(1, Some("t1"), Some("n1")),
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    let h = Harness::over(client);
    assert_eq!(h.ids("tasks"), vec!["t1"], "nothing was reset");
    assert_eq!(h.unit(&p1()).cursor, None);
    drop(h);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn a_unit_extent_counts_the_bootstrap_across_segments_sections_and_rounds() {
    // §7.7: UNIT_EXTENT starts the unit counters in the SUB_START snapshot;
    // each payload rise adds to them, and a section without it reports none.
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    h.client.subscribe(p2()).unwrap();
    let seen = Arc::new(std::sync::Mutex::new(Vec::<crate::SyncProgress>::new()));
    let sink = seen.clone();
    let _subscription = h
        .client
        .progress()
        .subscribe(move |progress| sink.lock().unwrap().push(progress.clone()));
    let extent = |rows_total, rows_done| Frame::UnitExtent {
        rows_total,
        rows_done,
    };
    h.round(vec![
        start(&id_of(&p1()), SubStatus::Active, true, vec![]),
        extent(5, 0),
        h.rows("tasks", &[&["t1", "p1", "a"], &["t2", "p1", "b"]]),
        h.rows("tasks", &[&["t3", "p1", "c"]]),
        end(4, Some(r#"{"tableIndex":0,"rowCursor":"t3"}"#)),
        start(&id_of(&p2()), SubStatus::Active, true, vec![]),
        h.rows("tasks", &[&["u1", "p2", "a"]]),
        end(4, Some(r#"{"tableIndex":0,"rowCursor":"u1"}"#)),
    ]);
    h.round(vec![
        start(&id_of(&p1()), SubStatus::Active, true, vec![]),
        extent(5, 3),
        h.rows("tasks", &[&["t4", "p1", "d"], &["t5", "p1", "e"]]),
        end(4, None),
    ]);
    let seen = seen.lock().unwrap();
    let (p1_id, p2_id) = (id_of(&p1()), id_of(&p2()));
    let p1_seen: Vec<_> = seen
        .iter()
        .filter(|p| p.unit_id.as_deref() == Some(p1_id.as_str()))
        .collect();
    assert_eq!(
        (p1_seen[0].unit_rows_total, p1_seen[0].unit_rows_processed),
        (Some(5), Some(0))
    );
    assert!(p1_seen.iter().all(|p| p.unit_rows_total == Some(5)));
    let processed: Vec<u64> = p1_seen
        .iter()
        .map(|p| p.unit_rows_processed.unwrap())
        .collect();
    assert!(
        processed.windows(2).all(|pair| pair[0] <= pair[1]),
        "{processed:?}"
    );
    assert_eq!(processed.last(), Some(&5));
    assert!(seen
        .iter()
        .filter(|p| p.unit_id.as_deref() == Some(p2_id.as_str()))
        .all(|p| p.unit_rows_total.is_none() && p.unit_rows_processed.is_none()));
    let last = seen.last().unwrap();
    assert_eq!(last.state, crate::ProgressState::Complete);
    assert_eq!(
        (last.unit_rows_total, last.unit_rows_processed),
        (Some(5), Some(5))
    );
    // A new attempt starts without unit counters.
    let second = seen.iter().rposition(|p| p.attempt == 1).unwrap() + 1;
    assert_eq!(seen[second].unit_rows_total, None);
}

#[test]
fn a_unit_total_rises_with_rows_written_during_the_bootstrap() {
    // §7.7: the total never falls below the rows processed.
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let rows = h.rows("tasks", &[&["t1", "p1", "a"], &["t2", "p1", "b"]]);
    h.round(vec![
        start(&id_of(&p1()), SubStatus::Active, true, vec![]),
        Frame::UnitExtent {
            rows_total: 1,
            rows_done: 0,
        },
        rows,
        end(4, None),
    ]);
    let last = h.client.progress().snapshot().unwrap();
    assert_eq!(
        (last.unit_rows_total, last.unit_rows_processed),
        (Some(2), Some(2))
    );
}

/// Every `RESTRICT` of a request with the id of the `PROGRESS` it follows.
fn restricts_of(frames: &[Frame]) -> Vec<(String, i64, Vec<String>)> {
    frames
        .windows(2)
        .filter_map(|pair| match pair {
            [Frame::Progress { id, .. }, Frame::Restrict { cursor, tables }] => {
                Some((id.clone(), *cursor, tables.clone()))
            }
            _ => None,
        })
        .collect()
}

/// A replica bumped from `tasks` generation t1 to t2 with `notes` kept: the
/// live tasks+notes unit `p1` holds restriction (3, [tasks]).
fn restricted_replica(name: &str) -> (Harness, String, String) {
    let path = generation_db(name);
    let pending = synced_replica(&path, &generated(1, Some("t1"), Some("n1")));
    let client = SyncClient::open_path(
        "units-client".into(),
        &generated(2, Some("t2"), Some("n1")),
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    (Harness::over(client), path, pending)
}

#[test]
fn a_restricted_unit_bootstraps_its_changed_tables_and_joins_at_the_kept_cursor() {
    let (mut h, path, pending) = restricted_replica("restrict");
    // §7.4.3: the unit keeps its echo and its kept cursor C = R = 3.
    let unit = h.unit(&p1());
    assert_eq!(
        (unit.cursor, unit.echo, unit.restriction),
        (
            Some(-1),
            Some(Vec::new()),
            Some(UnitRestriction {
                cursor: 3,
                tables: vec!["tasks".to_owned()],
            })
        )
    );
    let token = r#"{"asOfCommitSeq":4}"#;
    let first = h.rows("tasks", &[&["t1", "p1", "a"]]);
    let pushed = h.commit(4, &[("notes", Op::Upsert, &["n2", "p1", "o1", "mine"], 1)]);
    h.round(concat(vec![
        vec![
            applied(&pending, 4),
            start(&id_of(&p1()), SubStatus::Active, true, vec![]),
            first,
            end(3, Some(token)),
        ],
        live(4, vec![pushed]),
    ]));
    // §4.3: PROGRESS carries -1 until the first section, then the join
    // cursor and the token; RESTRICT follows it every round.
    let request = h.last();
    assert_eq!(progress_of(request), vec![(id_of(&p1()), -1, None)]);
    assert_eq!(
        restricts_of(request),
        vec![(id_of(&p1()), 3, vec!["tasks".to_owned()])]
    );
    let second = h.rows("tasks", &[&["t9", "p1", "b"]]);
    h.round(concat(vec![
        vec![
            start(&id_of(&p1()), SubStatus::Active, true, vec![]),
            second,
            end(3, None),
        ],
        live(4, vec![]),
    ]));
    let request = h.last();
    assert_eq!(
        progress_of(request),
        vec![(id_of(&p1()), 3, Some(token.to_owned()))]
    );
    assert_eq!(restricts_of(request).len(), 1);
    // Completion ends the restriction and the scan from C joins the unit;
    // the kept notes rows were never cleared.
    let unit = h.unit(&p1());
    assert_eq!((unit.cursor, unit.restriction), (None, None));
    assert_eq!(h.ids("tasks"), vec!["t1", "t9"]);
    assert_eq!(h.ids("notes"), vec!["n1", "n2"]);
    drop(h);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn a_reset_ends_the_restriction() {
    let (mut h, path, pending) = restricted_replica("restrict-reset");
    h.round(concat(vec![
        vec![
            applied(&pending, 4),
            start(&id_of(&p1()), SubStatus::Reset, false, vec![]),
            end(-1, None),
        ],
        live(4, vec![]),
    ]));
    let unit = h.unit(&p1());
    assert_eq!((unit.cursor, unit.restriction), (Some(-1), None));
    h.round(live(4, vec![]));
    assert_eq!(restricts_of(h.last()), vec![]);
    assert_eq!(progress_of(h.last()), vec![(id_of(&p1()), -1, None)]);
    drop(h);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn a_restricted_unit_owns_and_completes_the_tables_outside_its_restriction() {
    let h = Harness::new();
    let restricted = UnitRecord {
        id: id_of(&p1()),
        scopes: p1(),
        explicit: true,
        status: UnitStatus::Active,
        reason_code: None,
        cursor: Some(-1),
        bootstrap_state: None,
        seeded: Vec::new(),
        echo: Some(Vec::new()),
        restriction: Some(UnitRestriction {
            cursor: 3,
            tables: vec!["tasks".to_owned()],
        }),
    };
    let owners = |table: &str| {
        unit_owners(
            std::slice::from_ref(&restricted),
            h.client.schema.table(table).unwrap(),
            "other",
        )
    };
    assert_eq!(owners("notes").len(), 1);
    assert!(owners("tasks").is_empty());
    // §7.5: its kept notes rows are complete through the kept cursor, and
    // tasks stays pending until the restricted bootstrap ends.
    let base = project_window();
    let coverage = |table: &str| {
        entry_coverage(
            std::slice::from_ref(&restricted),
            table,
            h.client.schema.table(table),
            &base,
            "p1",
        )
        .0
    };
    assert_eq!(coverage("notes"), "complete");
    assert_eq!(coverage("tasks"), "pending");
}

/// Reopens the replica at `path` under `schema` and returns the tables the
/// open copied from their base halves.
fn rebuilt_at_open(path: &str, schema: &Value) -> Vec<String> {
    let client =
        SyncClient::open_path("units-client".into(), schema, ClientLimits::default(), path)
            .unwrap();
    let rebuilt = client.overlay_rebuilt_tables.borrow().clone();
    assert_eq!(
        Harness::over(client).ids("notes"),
        vec!["n1", "n2"],
        "the visible notes keep the overlay"
    );
    rebuilt
}

#[test]
fn an_open_rebuilds_the_overlay_of_the_tables_intent_names_only() {
    let path = generation_db("intent-overlay");
    let pending = synced_replica(&path, &generated(1, Some("t1"), Some("n1")));
    // §7.1: the pending write names notes; tasks and its rows are untouched
    // by a same-version reopen, a bump keeping both tables, and a bump
    // recreating tasks.
    for schema in [
        generated(1, Some("t1"), Some("n1")),
        generated(2, Some("t1"), Some("n1")),
        generated(3, Some("t2"), Some("n1")),
    ] {
        assert_eq!(rebuilt_at_open(&path, &schema), vec!["notes"]);
    }
    let client = SyncClient::open_path(
        "units-client".into(),
        &generated(3, Some("t2"), Some("n1")),
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    let mut h = Harness::over(client);
    let note = h.rows("notes", &[&["n1", "p1", "o1", "a"]]);
    let task = h.rows("tasks", &[&["t1", "p1", "a"]]);
    let pushed = h.commit(4, &[("notes", Op::Upsert, &["n2", "p1", "o1", "mine"], 1)]);
    h.round(concat(vec![
        vec![applied(&pending, 4)],
        h.bootstrap(&p1(), 4, vec![note, task], vec![]),
        live(4, vec![pushed]),
    ]));
    assert!(h.client.pending_commit_ids().is_empty());
    drop(h);
    // Without intent, neither a reopen nor a bump keeping every table copies
    // a row or refills the kept FTS projection.
    for schema in [
        generated(3, Some("t2"), Some("n1")),
        generated(4, Some("t2"), Some("n1")),
    ] {
        assert!(rebuilt_at_open(&path, &schema).is_empty());
    }
    let client = SyncClient::open_path(
        "units-client".into(),
        &generated(4, Some("t2"), Some("n1")),
        ClientLimits::default(),
        &path,
    )
    .unwrap();
    let matches: i64 = client
        .conn
        .query_row(
            "SELECT COUNT(*) FROM notes_fts WHERE notes_fts MATCH 'mine'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(matches, 1, "the kept FTS projection still indexes n2");
    drop(client);
    std::fs::remove_file(path).unwrap();
}

// -- §3.3 re-arming a revoked window value ---------------------------------------

fn revoke(unit: &UnitScopes) -> Vec<Frame> {
    concat(vec![
        vec![
            start(&id_of(unit), SubStatus::Revoked, false, vec![]),
            end(3, None),
        ],
        live(3, vec![]),
    ])
}

#[test]
fn the_same_window_rearms_a_revoked_value_once_until_the_server_accepts_it() {
    let mut h = Harness::new();
    let base = project_window();
    let p1_value = vec!["p1".to_owned()];
    h.client.set_window(&base, &p1_value).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    h.round(revoke(&p1()));
    assert_eq!(
        h.client.window_state(&base).unwrap(),
        WindowState {
            units: p1_value.clone(),
            pending: p1_value.clone(),
            revoked: p1_value.clone(),
        }
    );
    let coverage = h
        .client
        .query_snapshot(
            "SELECT 1",
            &[],
            &[WindowCoverage {
                table: "tasks".to_owned(),
                base: base.clone(),
                units: p1_value.clone(),
            }],
            None,
        )
        .unwrap()
        .coverage;
    assert_eq!(coverage.revoked.len(), 1);
    assert_eq!(coverage.revoked[0].unit, "p1");

    let rearmed = h.client.set_window(&base, &p1_value).unwrap();
    assert!(matches!(rearmed.sync, SyncIntent::Interactive));
    assert_eq!(h.unit(&p1()).status, UnitStatus::Active);
    assert!(h.client.window_state(&base).unwrap().revoked.is_empty());

    // Refused again: the identical window asks nothing.
    h.round(revoke(&p1()));
    let repeated = h.client.set_window(&base, &p1_value).unwrap();
    assert!(matches!(repeated.sync, SyncIntent::None));
    let unit = h.unit(&p1());
    assert_eq!(unit.status, UnitStatus::Revoked);
    assert_eq!(unit.reason_code.as_deref(), Some("sync.scope_revoked"));

    // A value that leaves the window and enters again registers once more.
    h.client.set_window(&base, &[]).unwrap();
    h.client.set_window(&base, &p1_value).unwrap();
    assert_eq!(h.unit(&p1()).status, UnitStatus::Active);

    // An accepted unit that a later round revokes re-arms on the next claim.
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    h.round(revoke(&p1()));
    h.client.set_window(&base, &p1_value).unwrap();
    assert_eq!(h.unit(&p1()).status, UnitStatus::Active);
}

#[test]
fn the_same_window_leaves_an_active_value_untouched() {
    let mut h = Harness::new();
    let base = project_window();
    let p1_value = vec!["p1".to_owned()];
    h.client.set_window(&base, &p1_value).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[&["t1", "p1", "a"]])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    let before = h.unit(&p1());
    let again = h.client.set_window(&base, &p1_value).unwrap();
    assert!(matches!(again.sync, SyncIntent::None));
    let after = h.unit(&p1());
    assert_eq!(
        (after.status, after.cursor, after.echo.is_some()),
        (before.status, before.cursor, before.echo.is_some())
    );
    assert!(!h.client.sync_needed());
}

#[test]
fn after_a_scopes_event_the_same_window_rearms_its_revoked_values() {
    let mut h = Harness::new();
    let base = project_window();
    let values = vec!["p1".to_owned(), "p2".to_owned()];
    let p3 = scopes(&[("project_id", "p3")]);
    h.client.set_window(&base, &values).unwrap();
    h.client.subscribe(p3.clone()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        vec![
            start(&id_of(&p2()), SubStatus::Revoked, false, vec![]),
            end(3, None),
        ],
        vec![
            start(&id_of(&p3), SubStatus::Revoked, false, vec![]),
            end(3, None),
        ],
        live(3, vec![]),
    ]));
    h.client.set_window(&base, &values).unwrap();
    h.round(revoke(&p2()));
    let quiet = h.client.set_window(&base, &values).unwrap();
    assert!(matches!(quiet.sync, SyncIntent::None));
    h.client.connect_realtime(&mut h.transport).unwrap();
    h.client
        .on_realtime_text(r#"{"event":"scopes","data":{"timestamp":1}}"#);
    assert_eq!(h.client.drain_scopes_changed(), 1);
    // The event changes no sync state (§8.7).
    assert_eq!(h.unit(&p2()).status, UnitStatus::Revoked);
    assert!(!h.client.sync_needed());
    let rearmed = h.client.set_window(&base, &values).unwrap();
    assert!(matches!(rearmed.sync, SyncIntent::Interactive));
    assert_eq!(h.unit(&p2()).status, UnitStatus::Active);
    // An explicit unit outside every window waits for its own subscribe.
    assert_eq!(h.unit(&p3).status, UnitStatus::Revoked);
}

// -- §5.11 authority queries over the accepted base ------------------------------

/// The task titles of a project, read from the accepted base.
fn titles_query() -> Value {
    json!({
        "name": "titles",
        "sql": "SELECT id, title, _sync_version AS version FROM tasks WHERE project_id = ? ORDER BY id",
        "bind": ["projectId"],
        "params": [{"name": "projectId", "type": "string", "nullable": false}],
        "coverage": [{"table": "tasks", "variable": "project_id", "units": ["projectId"]}],
        "reads": {"tasks": ["_sync_version", "id", "project_id", "title"]},
        "resultColumns": []
    })
}

/// A join with aggregates; the notes entry also fixes the org scope.
fn notes_query() -> Value {
    json!({
        "name": "notes",
        "sql": "SELECT count(n.id) AS notes, max(n.body) AS top FROM tasks t JOIN notes n ON n.project_id = t.project_id WHERE t.project_id = ? AND n.org_id = ?",
        "bind": ["projectId", "orgId"],
        "params": [
            {"name": "projectId", "type": "string", "nullable": false},
            {"name": "orgId", "type": "string", "nullable": true}
        ],
        "coverage": [
            {"table": "tasks", "variable": "project_id", "units": ["projectId"]},
            {"table": "notes", "variable": "project_id", "units": ["projectId"], "fixedScopes": {"org_id": "orgId"}}
        ],
        "reads": {"notes": ["body", "id", "org_id", "project_id"], "tasks": ["project_id"]},
        "resultColumns": []
    })
}

fn authority_harness() -> Harness {
    let limits = ClientLimits {
        authority_reads: [titles_query(), notes_query()]
            .into_iter()
            .map(|query| serde_json::from_value(query).unwrap())
            .collect(),
        ..Default::default()
    };
    Harness::over(SyncClient::new("units-client".into(), &schema(), limits).unwrap())
}

fn authority(h: &Harness, query: &str, params: Value) -> AuthorityReadResult {
    h.client
        .authority_read(&[(query.to_owned(), params.as_object().unwrap().clone())])
        .unwrap()
}

fn titles(h: &Harness, project: &str) -> Value {
    serde_json::to_value(&authority(h, "titles", json!({"projectId": project})).results[0].rows)
        .unwrap()
}

#[test]
fn an_authority_read_returns_the_accepted_base_through_settlement_and_rollback() {
    let mut h = authority_harness();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["t1", "p1", "base"], &["t3", "p1", "base3"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    let accepted = json!([
        {"id": "t1", "title": "base", "version": 1},
        {"id": "t3", "title": "base3", "version": 1}
    ]);
    // Without intent the authored statement runs unchanged.
    let query: AuthorityQuery = serde_json::from_value(titles_query()).unwrap();
    assert_eq!(
        h.client.authority_statement(&query).unwrap(),
        (query.sql.clone(), Vec::new(), Vec::new())
    );
    assert_eq!(titles(&h, "p1"), accepted);

    let edit = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "t1"), ("project_id", "p1"), ("title", "mine")],
        )])
        .unwrap();
    let created = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "t2"), ("project_id", "p1"), ("title", "fresh")],
        )])
        .unwrap();
    let refused = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "t3"), ("project_id", "p1"), ("title", "edit3")],
        )])
        .unwrap();
    assert_eq!(h.ids("tasks"), vec!["t1", "t2", "t3"]);
    // The shadow text both cores build, with its two bound values first.
    assert_eq!(
        h.client.authority_statement(&query).unwrap(),
        (
            "WITH \"tasks\" AS (SELECT \"id\",\"project_id\",\"title\",\"_sync_version\" FROM main.\"tasks\" WHERE CAST(\"id\" AS TEXT) NOT IN (SELECT value FROM json_each(?)) UNION ALL SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]'),json_extract(value,'$[3]') FROM json_each(?)) SELECT id, title, _sync_version AS version FROM tasks WHERE project_id = ? ORDER BY id".to_owned(),
            vec![
                json!(r#"["t1","t2","t3"]"#),
                json!(r#"[["t1","p1","base",1],["t3","p1","base3",1]]"#),
            ],
            ["t1", "t2", "t3"]
                .map(|id| AuthorityIntent {
                    table: "tasks".to_owned(),
                    row_id: id.to_owned(),
                    kind: "pending",
                })
                .to_vec()
        )
    );
    // A pending edit reads its accepted base; a pending creation is absent.
    assert_eq!(titles(&h, "p1"), accepted);

    // Acknowledged, the edit keeps its base until the server row arrives;
    // the rejected commits roll back to the base.
    h.round(concat(vec![
        vec![
            applied(&edit, 4),
            rejected(&created, "app.refused"),
            rejected(&refused, "app.refused"),
        ],
        live(3, vec![]),
    ]));
    assert_eq!(h.ids("tasks"), vec!["t1", "t3"]);
    assert_eq!(titles(&h, "p1"), accepted);
    assert_eq!(
        serde_json::to_value(
            &authority(&h, "titles", json!({"projectId": "p1"})).results[0].intent
        )
        .unwrap(),
        json!([{"table": "tasks", "rowId": "t1", "kind": "acknowledged"}])
    );

    let echo = h.commit(4, &[("tasks", Op::Upsert, &["t1", "p1", "mine"], 2)]);
    h.round(live(4, vec![echo]));
    assert_eq!(
        titles(&h, "p1"),
        json!([
            {"id": "t1", "title": "mine", "version": 2},
            {"id": "t3", "title": "base3", "version": 1}
        ])
    );
    let read = authority(&h, "titles", json!({"projectId": "p1"}));
    assert_eq!(
        read.revision,
        h.client.local_revision().unwrap().to_string()
    );
    assert!(read.results[0].complete);
}

#[test]
fn an_authority_join_aggregates_the_base_and_reports_subset_coverage() {
    let mut h = authority_harness();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![
        h.rows(
            "notes",
            &[&["n1", "p1", "o1", "alpha"], &["n2", "p1", "o1", "beta"]],
        ),
        h.rows("tasks", &[&["t1", "p1", "a"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    for (id, body) in [("n2", "zeta"), ("n3", "omega")] {
        h.client
            .mutate(vec![upsert(
                "notes",
                &[
                    ("id", id),
                    ("project_id", "p1"),
                    ("org_id", "o1"),
                    ("body", body),
                ],
            )])
            .unwrap();
    }
    let read = authority(&h, "notes", json!({"projectId": "p1", "orgId": "o1"}));
    let result = serde_json::to_value(&read.results[0]).unwrap();
    // The project unit proves the notes entry `{ project_id, org_id }`: its
    // variables are a subset and its echo restricts no org.
    assert_eq!(
        result,
        json!({
            "query": "notes",
            "rows": [{"notes": 2, "top": "beta"}],
            "coverage": [
                {"table": "tasks", "base": {"variable": "project_id"}, "unit": "p1", "state": "complete"},
                {"table": "notes", "base": {"variable": "project_id", "fixedScopes": {"org_id": "o1"}}, "unit": "p1", "state": "complete"}
            ],
            "complete": true,
            "intent": [
                {"table": "notes", "rowId": "n2", "kind": "pending"},
                {"table": "notes", "rowId": "n3", "kind": "pending"}
            ]
        })
    );
    // The same entry through the §7.5 snapshot coverage.
    let coverage = |h: &mut Harness, project: &str| {
        h.client
            .query_snapshot(
                "SELECT 1",
                &[],
                &[WindowCoverage {
                    table: "notes".to_owned(),
                    base: WindowBase {
                        variable: "project_id".to_owned(),
                        fixed_scopes: scopes(&[("org_id", "o1")]),
                    },
                    units: vec![project.to_owned()],
                }],
                None,
            )
            .unwrap()
            .coverage
    };
    assert!(coverage(&mut h, "p1").complete);
    let missing = coverage(&mut h, "p9");
    assert_eq!(missing.missing.len(), 1);
    assert_eq!(missing.missing[0].unit, "p9");

    let unknown = h.client.query_snapshot(
        "SELECT 1",
        &[],
        &[WindowCoverage {
            table: "missing".to_owned(),
            base: project_window(),
            units: vec!["p1".to_owned()],
        }],
        None,
    );
    assert!(unknown.unwrap_err().starts_with("sync.invalid_request:"));
}

#[test]
fn authority_coverage_reads_missing_revoked_and_pending_units() {
    let mut h = authority_harness();
    h.client.subscribe(p1()).unwrap();
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    let states = |h: &Harness, project: &str| {
        authority(h, "notes", json!({"projectId": project, "orgId": "o1"})).results[0]
            .coverage
            .iter()
            .map(|entry| entry.state)
            .collect::<Vec<_>>()
    };
    let snapshot = |h: &mut Harness, project: &str| {
        h.client
            .query_snapshot(
                "SELECT 1",
                &[],
                &[WindowCoverage {
                    table: "tasks".to_owned(),
                    base: project_window(),
                    units: vec![project.to_owned()],
                }],
                None,
            )
            .unwrap()
            .coverage
    };
    assert_eq!(states(&h, "p1"), ["complete", "complete"]);
    assert_eq!(states(&h, "p9"), ["missing", "missing"]);
    assert_eq!(snapshot(&mut h, "p9").missing.len(), 1);

    // Loss of access marks the unit revoked; rows are never evidence then.
    h.round(revoke(&p1()));
    let read = authority(&h, "notes", json!({"projectId": "p1", "orgId": "o1"}));
    assert!(!read.results[0].complete);
    assert_eq!(states(&h, "p1"), ["revoked", "revoked"]);
    let revoked = snapshot(&mut h, "p1");
    assert_eq!((revoked.pending.len(), revoked.revoked.len()), (1, 1));

    // Registered and not yet bootstrapped.
    h.client.subscribe(p2()).unwrap();
    assert_eq!(states(&h, "p2"), ["pending", "pending"]);
    let pending = snapshot(&mut h, "p2");
    assert_eq!((pending.pending.len(), pending.revoked.len()), (1, 0));
}
#[test]
fn an_echo_that_restricts_a_fixed_scope_leaves_the_entry_pending() {
    for (fence, state) in [("o1", "pending"), ("*", "complete")] {
        let mut h = authority_harness();
        h.client.subscribe(p1()).unwrap();
        let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
        h.round(concat(vec![
            h.bootstrap(
                &p1(),
                3,
                pages,
                vec![fenced("notes", EchoStatus::Active, &[("org_id", fence)])],
            ),
            live(3, vec![]),
        ]));
        let read = authority(&h, "notes", json!({"projectId": "p1", "orgId": "o1"}));
        let entries = &read.results[0].coverage;
        assert_eq!((entries[0].state, entries[1].state), ("complete", state));
        assert_eq!(read.results[0].complete, state == "complete");
    }
}

#[test]
fn an_authority_read_refuses_bad_requests_and_rolls_back_a_failed_statement() {
    let mut h = authority_harness();
    let fail = |h: &Harness, query: &str, params: Value| {
        h.client
            .authority_read(&[(query.to_owned(), params.as_object().unwrap().clone())])
            .unwrap_err()
    };
    let unknown = fail(&h, "other", json!({}));
    assert_eq!(unknown.code, "client.authority_query_unknown");
    assert_eq!(unknown.details, Some(json!({"query": "other"})));
    for (params, param) in [
        (json!({}), "projectId"),
        (json!({"projectId": "p1", "extra": 1}), "extra"),
        (json!({"projectId": 1}), "projectId"),
        (json!({"projectId": null}), "projectId"),
    ] {
        let error = fail(&h, "titles", params);
        assert_eq!(error.code, "sync.invalid_request");
        assert_eq!(
            error.details,
            Some(json!({"query": "titles", "param": param}))
        );
    }
    // A nullable param binds null but cannot name a unit.
    let error = fail(&h, "notes", json!({"projectId": "p1", "orgId": null}));
    assert_eq!(
        error.details,
        Some(json!({"query": "notes", "param": "orgId"}))
    );
    let none = SyncClient::new("plain".into(), &schema(), ClientLimits::default()).unwrap();
    let forbidden = none.authority_read(&[]).unwrap_err();
    assert_eq!(
        (forbidden.code.as_str(), forbidden.details),
        ("client.authority_read_forbidden", None)
    );

    // A statement that reads past its declared columns fails once a shadow
    // stands in for the table, and the read transaction is released.
    let limits = ClientLimits {
        authority_reads: vec![serde_json::from_value({
            let mut query = titles_query();
            query["reads"] = json!({"tasks": ["id", "project_id"]});
            query
        })
        .unwrap()],
        ..Default::default()
    };
    h = Harness::over(SyncClient::new("units-client".into(), &schema(), limits).unwrap());
    assert_eq!(titles(&h, "p1"), json!([]));
    h.client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "t1"), ("project_id", "p1"), ("title", "mine")],
        )])
        .unwrap();
    assert_eq!(
        fail(&h, "titles", json!({"projectId": "p1"})).code,
        "client.failed"
    );
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    let autocommit: bool = h.client.conn.is_autocommit();
    assert!(autocommit);
}

#[test]
fn an_explicit_unit_finishing_a_zero_row_bootstrap_publishes_its_derived_window_only() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    let registered = h.client.drain_change_batches();
    let base_key = window_base_key(&project_window());
    let windows = |batches: &[ClientChangeBatch]| {
        batches
            .iter()
            .flat_map(|batch| batch.windows.iter())
            .map(|window| (window.base_key.clone(), window.units.clone()))
            .collect::<Vec<_>>()
    };
    // No window references the unit: its base derives from its scope map.
    assert_eq!(
        windows(&registered),
        [(base_key.clone(), vec!["p1".to_owned()])]
    );
    let pages = vec![h.rows("notes", &[]), h.rows("tasks", &[])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, pages, vec![]),
        live(3, vec![]),
    ]));
    let completed = h.client.drain_change_batches();
    // SUB_END and the join to live each name the unit's derived base.
    let names = windows(&completed);
    assert!(!names.is_empty());
    assert!(names
        .iter()
        .all(|name| name == &(base_key.clone(), vec!["p1".to_owned()])));
    assert!(completed.iter().all(|batch| batch.tables.is_empty()));
    assert!(h.unit(&p1()).cursor.is_none());
}

#[test]
fn declared_indexes_reconcile_in_place_and_an_index_only_bump_keeps_rows_and_units() {
    let path = generation_db("declared-indexes");
    let pending = synced_replica(&path, &generated(1, Some("t1"), Some("n1")));
    Connection::open(&path)
        .unwrap()
        .execute_batch("CREATE INDEX app_tasks ON tasks(project_id)")
        .unwrap();
    let with_index = |version: i32, columns: &[&str], unique: bool| {
        let mut schema = generated(version, Some("t1"), Some("n1"));
        schema["tables"][0]["indexes"] =
            json!([{"name": "tasks_by_title", "columns": columns, "unique": unique}]);
        schema
    };
    let open = |schema: &Value| {
        SyncClient::open_path(
            "units-client".into(),
            schema,
            ClientLimits::default(),
            &path,
        )
        .unwrap()
    };
    // (table, unique, columns) of an index, read from SQLite.
    let definition = |client: &SyncClient, name: &str| {
        let table: Option<(String, bool)> = client
            .conn
            .query_row(
                "SELECT m.tbl_name, l.\"unique\" FROM sqlite_master AS m JOIN pragma_index_list(m.tbl_name) AS l ON l.name = m.name WHERE m.type = 'index' AND m.name = ?1",
                [name],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .unwrap();
        table.map(|(table, unique)| {
            let columns = client
                .conn
                .prepare("SELECT name FROM pragma_index_info(?1) ORDER BY seqno")
                .unwrap()
                .query_map([name], |row| row.get::<_, String>(0))
                .unwrap()
                .map(Result::unwrap)
                .collect::<Vec<_>>();
            (table, unique, columns)
        })
    };

    // §7.4.3: an index-only change keeps the generation, so the bump keeps
    // both tables, their rows and every unit, and creates the index on both
    // halves.
    let h = Harness::over(open(&with_index(2, &["title"], false)));
    assert_eq!(h.ids("tasks"), vec!["t1"]);
    assert_eq!(h.ids("notes"), vec!["n1", "n2"]);
    assert_eq!(base_ids(&h.client, "tasks"), vec!["t1"]);
    assert_eq!(h.client.pending_commit_ids(), vec![pending]);
    for unit in [org(), p1()] {
        assert_eq!(h.unit(&unit).cursor, None, "the unit stays live");
        assert_eq!(h.unit(&unit).restriction, None);
    }
    assert_eq!(
        definition(&h.client, "tasks_by_title"),
        Some(("tasks".to_owned(), false, vec!["title".to_owned()]))
    );
    assert_eq!(
        definition(&h.client, "_syncular_base_tasks_by_title"),
        Some((
            "_syncular_base_tasks".to_owned(),
            false,
            vec!["title".to_owned()]
        ))
    );
    assert_eq!(
        h.client.get_meta("localIndexes").unwrap().as_deref(),
        Some(r#"{"tasks":["tasks_by_title"]}"#)
    );
    drop(h);

    // A changed definition is dropped and recreated at a same-version open.
    let client = open(&with_index(2, &["project_id", "title"], true));
    assert_eq!(
        definition(&client, "tasks_by_title"),
        Some((
            "tasks".to_owned(),
            true,
            vec!["project_id".to_owned(), "title".to_owned()]
        ))
    );
    drop(client);

    // A declared index the schema drops goes; the application index stays.
    let client = open(&generated(2, Some("t1"), Some("n1")));
    assert_eq!(definition(&client, "tasks_by_title"), None);
    assert_eq!(definition(&client, "_syncular_base_tasks_by_title"), None);
    assert!(definition(&client, "app_tasks").is_some());
    assert_eq!(
        client.get_meta("localIndexes").unwrap().as_deref(),
        Some("{}")
    );
    drop(client);

    // A replica without the record adopts the declared indexes that exist and
    // never an application index.
    let conn = Connection::open(&path).unwrap();
    conn.execute_batch(
        "CREATE INDEX tasks_by_title ON tasks(title);
         DELETE FROM _syncular_meta WHERE key = 'localIndexes';",
    )
    .unwrap();
    drop(conn);
    let client = open(&with_index(2, &["title"], false));
    assert!(definition(&client, "app_tasks").is_some());
    assert_eq!(
        client.get_meta("localIndexes").unwrap().as_deref(),
        Some(r#"{"tasks":["tasks_by_title"]}"#)
    );
    drop(client);
    let client = open(&generated(2, Some("t1"), Some("n1")));
    assert_eq!(definition(&client, "tasks_by_title"), None);
    assert!(definition(&client, "app_tasks").is_some());
    assert_eq!(client.query("SELECT id FROM tasks", &[]).unwrap().len(), 1);
    drop(client);
    let _ = std::fs::remove_file(&path);
}

// -- §7.3.4 a local purge and the units over its rows --------------------------

fn purge_secret(purge_id: &str) -> LocalDataPurgeInput {
    LocalDataPurgeInput {
        purge_id: purge_id.into(),
        targets: vec![LocalDataPurgeTarget::Table {
            table: "tasks".into(),
            selectors: BTreeMap::from([("title".into(), vec!["secret".into()])]),
        }],
    }
}

#[test]
fn a_local_purge_rewinds_exactly_the_units_holding_a_purged_row() {
    let mut h = Harness::new();
    h.client.subscribe(p1()).unwrap();
    h.client.subscribe(p2()).unwrap();
    h.client.subscribe(org()).unwrap();
    let p1_pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["t1", "p1", "secret"], &["t2", "p1", "plain"]]),
    ];
    let p2_pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["t3", "p2", "plain"]]),
    ];
    let org_pages = vec![h.rows("notes", &[&["n1", "p1", "o1", "x"]])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, p1_pages, vec![]),
        h.bootstrap(&p2(), 3, p2_pages, vec![]),
        h.bootstrap(&org(), 3, org_pages, vec![]),
        live(3, vec![]),
    ]));
    let pending = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "o1"), ("project_id", "p2"), ("title", "offline")],
        )])
        .unwrap();
    let (held_p2, held_org) = (h.unit(&p2()), h.unit(&org()));
    assert_eq!(h.unit(&p1()).cursor, None);

    let result = h
        .client
        .purge_local_data(&purge_secret("purge-refill-001"))
        .unwrap();
    assert_eq!((result.purged_rows, result.dropped_commits), (1, 0));
    assert_eq!(h.ids("tasks"), vec!["o1", "t2", "t3"]);
    let unit = h.unit(&p1());
    assert_eq!(
        (unit.status, unit.cursor, unit.bootstrap_state, unit.seeded),
        (UnitStatus::Active, Some(-1), None, Vec::<String>::new())
    );
    assert_eq!((h.unit(&p2()), h.unit(&org())), (held_p2, held_org));
    let outbox: Vec<String> = h
        .client
        .pending_commits()
        .unwrap()
        .into_iter()
        .map(|commit| commit.client_commit_id)
        .collect();
    assert_eq!(outbox, vec![pending]);

    // The next authorized round bootstraps p1 again and refills the row.
    let pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["t1", "p1", "secret"], &["t2", "p1", "plain"]]),
    ];
    h.round(concat(vec![
        h.bootstrap(&p1(), 4, pages, vec![]),
        live(4, vec![]),
    ]));
    assert_eq!(h.ids("tasks"), vec!["o1", "t1", "t2", "t3"]);
    assert_eq!(h.unit(&p1()).cursor, None);
}

/// A file replica purged the 0.105.12 way (the purge ran, its receipt is
/// recorded, the units stayed at their cursors), then opened by this build.
fn legacy_repair(name: &str, selectors: BTreeMap<String, Vec<String>>, rewound: &[&str]) {
    let dir = std::env::temp_dir().join(format!("syncular-{name}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).expect("replica dir");
    let path = dir.join("client.db");
    let open = || {
        SyncClient::open_path_with_identity(
            Some("refill-client".to_owned()),
            &schema(),
            ClientLimits::default(),
            path.to_str().expect("utf-8 path"),
        )
        .expect("file client")
    };
    let p4 = scopes(&[("project_id", "p4")]);
    let mut h = Harness::over(open());
    for unit in [p1(), p2(), org(), p4.clone()] {
        h.client.subscribe(unit).unwrap();
    }
    let p1_pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["t1", "p1", "secret"], &["t2", "p1", "plain"]]),
    ];
    let p2_pages = vec![
        h.rows("notes", &[]),
        h.rows("tasks", &[&["t3", "p2", "plain"]]),
    ];
    let org_pages = vec![h.rows("notes", &[&["n1", "p1", "o1", "x"]])];
    h.round(concat(vec![
        h.bootstrap(&p1(), 3, p1_pages, vec![]),
        h.bootstrap(&p2(), 3, p2_pages, vec![]),
        h.bootstrap(&org(), 3, org_pages, vec![]),
        vec![
            start(&id_of(&p4), SubStatus::Revoked, false, vec![]),
            end(-1, None),
        ],
        live(3, vec![]),
    ]));
    assert_eq!(h.unit(&p4).status, UnitStatus::Revoked);
    let pending = h
        .client
        .mutate(vec![upsert(
            "tasks",
            &[("id", "o1"), ("project_id", "p2"), ("title", "offline")],
        )])
        .unwrap();
    h.client
        .purge_local_data(&LocalDataPurgeInput {
            purge_id: "legacy-002".into(),
            targets: vec![LocalDataPurgeTarget::Table {
                table: "tasks".into(),
                selectors,
            }],
        })
        .unwrap();
    h.client
        .conn
        .execute_batch(
            "UPDATE _syncular_units SET cursor = NULL WHERE status = 'active' AND cursor = -1;
             DELETE FROM _syncular_meta WHERE key = 'localPurgeRepair:refill';",
        )
        .unwrap();
    let rows = (h.ids("tasks"), h.ids("notes"));
    let revoked = h.unit(&p4);
    drop(h);

    let h = Harness::over(open());
    // Opening fetches nothing and keeps rows and pending work.
    assert_eq!((h.ids("tasks"), h.ids("notes")), rows);
    assert_eq!(
        h.client.pending_commits().unwrap()[0].client_commit_id,
        pending
    );
    let catching_up = |h: &Harness| -> Vec<String> {
        h.client
            .units()
            .unwrap()
            .into_iter()
            .filter(|unit| unit.status == UnitStatus::Active && unit.cursor == Some(-1))
            .map(|unit| unit.scopes.values().cloned().collect::<Vec<_>>().join(","))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    };
    assert_eq!(catching_up(&h), rewound);
    assert_eq!(h.unit(&p4), revoked);
    assert_eq!(h.unit(&org()).cursor, None);
    drop(h);
    // The marker holds: a second open rewinds nothing more.
    let h = Harness::over(open());
    assert_eq!(catching_up(&h), rewound);
    h.client
        .conn
        .execute(
            "UPDATE _syncular_units SET cursor = NULL WHERE status = 'active'",
            [],
        )
        .unwrap();
    drop(h);
    let h = Harness::over(open());
    assert!(catching_up(&h).is_empty());
    drop(h);
    std::fs::remove_dir_all(&dir).expect("remove replica dir");
}

#[test]
fn legacy_repair_with_a_scope_selector_rewinds_only_the_units_holding_its_values() {
    legacy_repair(
        "refill-scope",
        BTreeMap::from([("project_id".into(), vec!["p1".into()])]),
        &["p1"],
    );
}

#[test]
fn legacy_repair_with_a_selector_on_no_scope_column_rewinds_every_covering_unit() {
    legacy_repair(
        "refill-table",
        BTreeMap::from([("title".into(), vec!["secret".into()])]),
        &["p1", "p2"],
    );
}
