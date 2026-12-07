//! §12.4 routing: sync rounds reach the in-process local authority until
//! attach completes, then the remote transport. The replica rebinds to the
//! remote server through the §2.1 log-epoch reset, so the client core adds
//! no logic. While the authority serves the client there is no realtime
//! channel and no segment endpoint: the authority delivers bootstrap rows
//! inline (§5.7).

use std::sync::{Arc, Mutex};

use syncular_authority::{AuthorityError, AuthorityState, LocalAuthority};

use super::HostTransport;
use crate::{
    BlobDownload, BlobUploadGrant, SegmentFetch, SegmentRequest, Transport, TransportError,
    LOCAL_AUTHORITY_UNCONFIGURED_CODE,
};

pub(super) fn unconfigured(message: &'static str) -> TransportError {
    TransportError::new(LOCAL_AUTHORITY_UNCONFIGURED_CODE, message)
}

fn transport_error(error: AuthorityError) -> TransportError {
    TransportError {
        code: error.code,
        message: error.message,
        details: error.details,
    }
}

fn authority_error(error: TransportError) -> AuthorityError {
    AuthorityError {
        code: error.code,
        message: error.message,
        details: error.details,
    }
}

fn refused(message: &'static str) -> TransportError {
    TransportError::new("sync.invalid_request", message)
}

/// The §12 local authority in front of a remote transport `R`.
pub struct LocalAuthorityTransport<R> {
    path: String,
    /// Opened by `create` with the client's schema. Every round view
    /// (`fork_round`) shares it, so attach and rounds serialize on it.
    authority: Arc<Mutex<Option<LocalAuthority>>>,
    pub(super) remote: R,
    /// A remote server is configured (`baseUrl`): attach and abandon
    /// need it.
    remote_configured: bool,
}

impl<R> LocalAuthorityTransport<R> {
    /// `path` is the authority's own SQLite file (`":memory:"` for
    /// tests), never the replica's: the client's schema reset drops
    /// every replica table outside `_syncular_*`.
    pub fn new(path: impl Into<String>, remote: R, remote_configured: bool) -> Self {
        Self {
            path: path.into(),
            authority: Arc::new(Mutex::new(None)),
            remote,
            remote_configured,
        }
    }

    fn local_active(&self) -> bool {
        self.authority
            .lock()
            .expect("local authority lock")
            .as_ref()
            .is_none_or(|authority| authority.state() != AuthorityState::Attached)
    }
}

impl LocalAuthorityTransport<HostTransport> {
    pub(super) fn fork_round(&self) -> Self {
        Self {
            path: self.path.clone(),
            authority: self.authority.clone(),
            remote: self.remote.fork_round(),
            remote_configured: self.remote_configured,
        }
    }

    pub(super) fn shutdown(&mut self) {
        self.remote.shutdown();
        *self.authority.lock().expect("local authority lock") = None;
    }
}

impl<R: Transport> Transport for LocalAuthorityTransport<R> {
    fn sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        let mut authority = self.authority.lock().expect("local authority lock");
        match authority.as_mut() {
            None => Err(unconfigured(
                "the local authority opens with create; create a client first",
            )),
            Some(local) if local.state() != AuthorityState::Attached => {
                local.sync(request).map_err(transport_error)
            }
            Some(_) => {
                drop(authority);
                self.remote.sync(request)
            }
        }
    }

    fn remote_operation(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        self.remote.remote_operation(request)
    }

    fn realtime_sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        if self.local_active() {
            return Err(refused("the local authority has no realtime channel"));
        }
        self.remote.realtime_sync(request)
    }

    fn download_segment(
        &mut self,
        request: &SegmentRequest,
        on_progress: &mut dyn FnMut(u64),
    ) -> Result<Vec<u8>, TransportError> {
        if self.local_active() {
            return Err(refused("the local authority has no segment endpoint"));
        }
        self.remote.download_segment(request, on_progress)
    }

    fn download_segments(
        &mut self,
        fetches: &[SegmentFetch],
        on_progress: &mut (dyn FnMut(usize, u64) + Send),
    ) -> Vec<Result<Vec<u8>, TransportError>> {
        if self.local_active() {
            return fetches
                .first()
                .map(|_| Err(refused("the local authority has no segment endpoint")))
                .into_iter()
                .collect();
        }
        self.remote.download_segments(fetches, on_progress)
    }

    fn supports_url_fetch(&self) -> bool {
        self.remote.supports_url_fetch()
    }

    fn fetch_url(
        &mut self,
        url: &str,
        byte_length: u64,
        on_progress: &mut dyn FnMut(u64),
    ) -> Result<Vec<u8>, TransportError> {
        if self.local_active() {
            return Err(refused("the local authority has no segment endpoint"));
        }
        self.remote.fetch_url(url, byte_length, on_progress)
    }

    fn blob_upload(
        &mut self,
        blob_id: &str,
        bytes: &[u8],
        media_type: Option<&str>,
    ) -> Result<(), TransportError> {
        self.remote.blob_upload(blob_id, bytes, media_type)
    }

    fn blob_download(
        &mut self,
        blob_id: &str,
        byte_length: Option<u64>,
    ) -> Result<BlobDownload, TransportError> {
        self.remote.blob_download(blob_id, byte_length)
    }

    fn fetch_blob_url(
        &mut self,
        url: &str,
        byte_length: Option<u64>,
    ) -> Result<Vec<u8>, TransportError> {
        self.remote.fetch_blob_url(url, byte_length)
    }

    fn blob_upload_grant(
        &mut self,
        blob_id: &str,
        byte_length: u64,
        media_type: Option<&str>,
    ) -> Result<BlobUploadGrant, TransportError> {
        self.remote
            .blob_upload_grant(blob_id, byte_length, media_type)
    }

    fn blob_put_url(
        &mut self,
        blob_id: &str,
        url: &str,
        bytes: &[u8],
        media_type: Option<&str>,
    ) -> Result<(), TransportError> {
        self.remote.blob_put_url(blob_id, url, bytes, media_type)
    }

    fn realtime_connect(&mut self, client_id: &str) -> Result<(), TransportError> {
        if self.local_active() {
            return Err(refused("the local authority has no realtime channel"));
        }
        self.remote.realtime_connect(client_id)
    }

    fn round_deadline(&self) -> Option<std::time::Duration> {
        self.remote.round_deadline()
    }

    fn set_round_deadline(&mut self, deadline: Option<std::time::Instant>) {
        self.remote.set_round_deadline(deadline);
    }

    fn set_idle_bound(&mut self, bound: Option<std::time::Duration>) {
        self.remote.set_idle_bound(bound);
    }

    fn set_client_id(&mut self, client_id: &str) {
        self.remote.set_client_id(client_id);
    }

    fn set_round(&mut self, attempt: Option<u64>) {
        self.remote.set_round(attempt);
    }

    fn realtime_send(&mut self, text: &str) -> Result<(), TransportError> {
        self.remote.realtime_send(text)
    }

    fn realtime_close(&mut self) -> Result<(), TransportError> {
        self.remote.realtime_close()
    }

    fn open_local_authority(
        &mut self,
        schema: &serde_json::Value,
        replica_path: Option<&str>,
    ) -> Result<(), TransportError> {
        if self.path != ":memory:" && replica_path == Some(self.path.as_str()) {
            return Err(TransportError::new(
                "sync.invalid_request",
                "localAuthorityPath must name a file other than the replica's dbPath",
            ));
        }
        let mut authority = self.authority.lock().expect("local authority lock");
        // Close the previous authority before reopening its file.
        *authority = None;
        *authority = Some(LocalAuthority::open(&self.path, schema).map_err(transport_error)?);
        Ok(())
    }

    fn local_authority_state(&self) -> Option<&'static str> {
        self.authority
            .lock()
            .expect("local authority lock")
            .as_ref()
            .map(|authority| match authority.state() {
                AuthorityState::Local => "local",
                AuthorityState::Attaching => "attaching",
                AuthorityState::Attached => "attached",
            })
    }

    fn attach_local_authority(&mut self) -> Result<(), TransportError> {
        if !self.remote_configured {
            return Err(unconfigured(
                "attachLocalAuthority needs a baseUrl for the remote server",
            ));
        }
        let remote = &mut self.remote;
        let mut authority = self.authority.lock().expect("local authority lock");
        authority
            .as_mut()
            .ok_or_else(|| {
                unconfigured("the local authority opens with create; create a client first")
            })?
            .attach(&mut |request: &[u8]| remote.sync(request).map_err(authority_error))
            .map_err(transport_error)
    }

    fn abandon_local_authority_attach(&mut self) -> Result<(), TransportError> {
        if !self.remote_configured {
            return Err(unconfigured(
                "abandonLocalAuthorityAttach needs a baseUrl for the remote server",
            ));
        }
        let remote = &mut self.remote;
        let mut authority = self.authority.lock().expect("local authority lock");
        authority
            .as_mut()
            .ok_or_else(|| {
                unconfigured("the local authority opens with create; create a client first")
            })?
            .abandon_attach(Some(&mut |request: &[u8]| {
                remote.sync(request).map_err(authority_error)
            }))
            .map_err(transport_error)
    }
}
