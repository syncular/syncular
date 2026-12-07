use super::HostTransport;
use crate::Transport;

#[cfg(not(feature = "local-authority"))]
#[test]
fn a_local_authority_path_without_the_feature_fails_with_the_unconfigured_code() {
    let error = HostTransport::from_config(
        &serde_json::json!({ "localAuthorityPath": "authority.sqlite" }),
    )
    .err()
    .expect("a build without local-authority refuses localAuthorityPath");
    assert!(
        error.starts_with("client.local_authority_unconfigured:"),
        "{error}"
    );
}

#[test]
fn a_config_without_a_local_authority_reports_none() {
    let mut transport = HostTransport::from_config(&serde_json::json!({}))
        .ok()
        .unwrap();
    assert_eq!(transport.local_authority_state(), None);
    let error = transport.attach_local_authority().unwrap_err();
    assert_eq!(error.code, "client.local_authority_unconfigured");
    let error = transport.abandon_local_authority_attach().unwrap_err();
    assert_eq!(error.code, "client.local_authority_unconfigured");
}

#[cfg(feature = "local-authority")]
mod with_feature {
    use serde_json::{json, Map, Value};
    use syncular_authority::LocalAuthority;

    use super::super::{HostTransport, LocalAuthorityTransport};
    use crate::{
        ClientLimits, Mutation, SegmentFetch, SegmentRequest, SyncClient, SyncOutcome, Transport,
        TransportError, UnitScopes,
    };

    fn schema() -> Value {
        json!({
            "version": 1,
            "tables": [{
                "name": "todos",
                "columns": [
                    { "name": "id", "type": "string", "nullable": false },
                    { "name": "list_id", "type": "string", "nullable": false }
                ],
                "primaryKey": "id",
                "scopes": [{ "pattern": "list:{list_id}", "column": "list_id" }]
            }]
        })
    }

    /// The remote server: a second authority that serves the requests the
    /// first one's attach and the client's later rounds send it.
    struct AuthorityServer {
        server: LocalAuthority,
        syncs: usize,
    }

    impl Transport for AuthorityServer {
        fn sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
            self.syncs += 1;
            self.server.sync(request).map_err(|error| TransportError {
                code: error.code,
                message: error.message,
                details: error.details,
            })
        }
        fn realtime_sync(&mut self, _request: &[u8]) -> Result<Vec<u8>, TransportError> {
            Err(TransportError::new("sync.transport_failed", "no socket"))
        }
        fn download_segment(
            &mut self,
            _request: &SegmentRequest,
            _on_progress: &mut dyn FnMut(u64),
        ) -> Result<Vec<u8>, TransportError> {
            Err(TransportError::new("sync.transport_failed", "no segments"))
        }
        fn realtime_connect(&mut self, _client_id: &str) -> Result<(), TransportError> {
            Err(TransportError::new("sync.transport_failed", "no socket"))
        }
        fn realtime_send(&mut self, _text: &str) -> Result<(), TransportError> {
            Ok(())
        }
        fn realtime_close(&mut self) -> Result<(), TransportError> {
            Ok(())
        }
    }

    #[test]
    fn a_configured_path_routes_to_the_authority_and_refuses_what_it_lacks() {
        let mut transport =
            HostTransport::from_config(&json!({ "localAuthorityPath": ":memory:" }))
                .ok()
                .unwrap();
        assert!(matches!(transport, HostTransport::Local(_)));
        // The authority opens with the client's schema at create.
        assert_eq!(transport.local_authority_state(), None);
        assert_eq!(
            transport.sync(b"").unwrap_err().code,
            "client.local_authority_unconfigured"
        );
        assert_eq!(
            transport.realtime_connect("device-1").unwrap_err().code,
            "sync.invalid_request"
        );
        let refused = transport.download_segments(
            &[SegmentFetch::Url {
                url: "https://cdn.example.com/s1".to_owned(),
                byte_length: 1 << 20,
            }],
            &mut |_, _| {},
        );
        assert_eq!(refused.len(), 1);
        assert_eq!(
            refused[0].as_ref().unwrap_err().code,
            "sync.invalid_request"
        );
        // Attach needs a remote server.
        let error = transport.attach_local_authority().unwrap_err();
        assert_eq!(error.code, "client.local_authority_unconfigured");
    }

    /// The client's `crdt-yjs` feature gives the local authority its merger,
    /// so a crdt commit is accepted instead of `sync.crdt_merge_failed`.
    #[cfg(feature = "crdt-yjs")]
    #[test]
    fn a_crdt_commit_through_the_local_authority_is_merged() {
        let schema = json!({
            "version": 1,
            "tables": [{
                "name": "notes",
                "columns": [
                    { "name": "id", "type": "string", "nullable": false },
                    { "name": "list_id", "type": "string", "nullable": false },
                    { "name": "doc", "type": "crdt", "nullable": true, "crdtType": "yjs-doc" }
                ],
                "primaryKey": "id",
                "scopes": [{ "pattern": "list:{list_id}", "column": "list_id" }]
            }]
        });
        let mut transport =
            HostTransport::from_config(&json!({ "localAuthorityPath": ":memory:" }))
                .ok()
                .unwrap();
        transport
            .open_local_authority(&schema, None)
            .expect("open the local authority");
        let mut client = SyncClient::new_with_identity(
            Some("device-1".to_owned()),
            &schema,
            ClientLimits::default(),
        )
        .expect("client");
        client
            .subscribe(UnitScopes::from([("list_id".to_owned(), "l1".to_owned())]))
            .expect("subscribe");
        client
            .mutate(vec![Mutation::Upsert {
                table: "notes".to_owned(),
                values: Map::from_iter([
                    ("id".to_owned(), json!("n1")),
                    ("list_id".to_owned(), json!("l1")),
                    ("doc".to_owned(), Value::Null),
                ]),
                base_version: None,
            }])
            .expect("mutate");
        client
            .crdt_insert_text("notes", "n1", "doc", "text", 0, "éa")
            .expect("crdt insert");
        let outcome = client.sync_until_idle(&mut transport, None);
        assert!(
            matches!(outcome, SyncOutcome::Ok(_)),
            "{:?}",
            outcome.to_json()
        );
        assert!(client.pending_commit_ids().is_empty());
        assert!(client.rejections().is_empty(), "{:?}", client.rejections());
        assert_eq!(
            client.crdt_text("notes", "n1", "doc", "text").unwrap(),
            "éa"
        );
    }

    #[test]
    fn the_authority_path_must_differ_from_the_replica_and_be_a_string() {
        let mut transport =
            HostTransport::from_config(&json!({ "localAuthorityPath": "/data/app.sqlite" }))
                .ok()
                .unwrap();
        let error = transport
            .open_local_authority(&schema(), Some("/data/app.sqlite"))
            .unwrap_err();
        assert_eq!(error.code, "sync.invalid_request");
        for path in [json!(""), json!(7)] {
            assert!(HostTransport::from_config(&json!({ "localAuthorityPath": path })).is_err());
        }
    }

    #[test]
    fn rounds_reach_the_authority_until_attach_then_the_remote_server() {
        let schema = schema();
        let remote = AuthorityServer {
            server: LocalAuthority::open(":memory:", &schema).expect("open the remote"),
            syncs: 0,
        };
        let mut transport = LocalAuthorityTransport::new(":memory:", remote, true);
        transport
            .open_local_authority(&schema, None)
            .expect("open the local authority");
        assert_eq!(transport.local_authority_state(), Some("local"));

        let mut client = SyncClient::new_with_identity(
            Some("device-1".to_owned()),
            &schema,
            ClientLimits::default(),
        )
        .expect("client");
        client
            .subscribe(UnitScopes::from([("list_id".to_owned(), "l1".to_owned())]))
            .expect("subscribe");
        client
            .mutate(vec![Mutation::Upsert {
                table: "todos".to_owned(),
                values: Map::from_iter([
                    ("id".to_owned(), json!("t1")),
                    ("list_id".to_owned(), json!("l1")),
                ]),
                base_version: None,
            }])
            .expect("mutate");
        let outcome = client.sync_until_idle(&mut transport, None);
        assert!(
            matches!(outcome, SyncOutcome::Ok(_)),
            "{:?}",
            outcome.to_json()
        );
        assert!(client.pending_commit_ids().is_empty());
        assert_eq!(
            transport.remote.syncs, 0,
            "the local authority served the round"
        );
        let error = client.connect_realtime(&mut transport).unwrap_err();
        assert_eq!(error.code, "sync.invalid_request");

        transport.attach_local_authority().expect("attach");
        assert_eq!(transport.local_authority_state(), Some("attached"));
        let uploads = transport.remote.syncs;
        assert!(uploads > 0, "attach uploaded through the remote transport");

        // The remote server's log epoch differs, so the replica resets and
        // bootstraps the attached row from it.
        let outcome = client.sync_until_idle(&mut transport, None);
        assert!(
            matches!(outcome, SyncOutcome::Ok(_)),
            "{:?}",
            outcome.to_json()
        );
        assert!(transport.remote.syncs > uploads);
        let rows = client.read_rows("todos").expect("rows");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].row_id, "t1");
        assert!(rows[0].version >= 1);
    }
}
