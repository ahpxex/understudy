//! Stand-ins: in an isolated instance, a test answers what the app would
//! otherwise ask the operating system, such as which file to open in a file
//! dialog. Synthetic page events cannot reach a native panel, and an isolated
//! instance must never put one in front of the user, so the app asks
//! [`StandIns`] instead at the line where it would present the panel, and
//! everything above that line runs as it does for a user.
//!
//! A request carries a kind (`dialog.open`, `dialog.save`, `dialog.message`,
//! or any name the app and its tests agree on) and a JSON description. It is
//! answered by the oldest answer a test queued for its kind; without one it
//! waits until a test responds to it, for at most [`UNANSWERED_TIMEOUT`].
//! Every request is recorded, so a test can also check what the app asked.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Serialize, Serializer};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::oneshot;

/// How long a request without a queued answer waits for a test to respond.
pub const UNANSWERED_TIMEOUT: Duration = Duration::from_secs(30);

/// The stand-ins of an isolated instance, from [`stand_ins`].
#[derive(Default)]
pub struct StandIns {
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    next_id: u64,
    queued: HashMap<String, VecDeque<Value>>,
    requests: Vec<Record>,
}

struct Record {
    id: u64,
    kind: String,
    request: Value,
    status: Status,
}

enum Status {
    /// Waiting for a test; the sender resolves the app's request.
    Pending(oneshot::Sender<Value>),
    Answered(Value),
    /// Nobody answered in time, or a reset dropped the request.
    Unanswered,
}

/// Why a stand-in could not answer.
#[derive(Debug)]
pub enum StandInError {
    /// No test answered within [`UNANSWERED_TIMEOUT`].
    Unanswered { kind: String },
    /// A test reset the stand-ins while the request waited.
    Reset { kind: String },
    /// The request could not be described as JSON.
    Request(serde_json::Error),
    /// The test's answer does not have the shape the app expects.
    Answer {
        kind: String,
        error: serde_json::Error,
    },
    /// The app runs normally, where nothing stands in for the system.
    Unavailable,
}

impl StandInError {
    pub fn code(&self) -> &'static str {
        match self {
            StandInError::Unanswered { .. } => "understudy/stand-in-unanswered",
            StandInError::Reset { .. } => "understudy/stand-in-reset",
            StandInError::Request(_) | StandInError::Answer { .. } => "understudy/stand-in-invalid",
            StandInError::Unavailable => "understudy/not-isolated",
        }
    }
}

impl std::fmt::Display for StandInError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            StandInError::Unanswered { kind } => write!(
                f,
                "No answer for the {kind} stand-in within {} s; queue one before the app asks",
                UNANSWERED_TIMEOUT.as_secs()
            ),
            StandInError::Reset { kind } => {
                write!(f, "The stand-ins were reset while {kind} waited")
            }
            StandInError::Request(error) => write!(f, "The request is not JSON: {error}"),
            StandInError::Answer { kind, error } => {
                write!(f, "The answer for {kind} does not fit the request: {error}")
            }
            StandInError::Unavailable => {
                f.write_str("Stand-ins answer only in an isolated instance")
            }
        }
    }
}

impl std::error::Error for StandInError {}

/// Serialized as the endpoint's failures are, for the page's command.
impl Serialize for StandInError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        json!({ "code": self.code(), "message": self.to_string() }).serialize(serializer)
    }
}

/// The stand-ins of an isolated instance; `None` in any other launch, where
/// the app asks the system as usual.
pub fn stand_ins<R: Runtime>(app: &AppHandle<R>) -> Option<Arc<StandIns>> {
    app.try_state::<Arc<StandIns>>()
        .map(|state| state.inner().clone())
}

impl StandIns {
    /// Answers a request of `kind` described by `request`: with the oldest
    /// answer queued for that kind, or else the one a test responds with.
    pub async fn answer<T: DeserializeOwned>(
        &self,
        kind: &str,
        request: &impl Serialize,
    ) -> Result<T, StandInError> {
        let request = serde_json::to_value(request).map_err(StandInError::Request)?;
        let answer = self.ask(kind, request, UNANSWERED_TIMEOUT).await?;
        serde_json::from_value(answer).map_err(|error| StandInError::Answer {
            kind: kind.to_owned(),
            error,
        })
    }

    pub(crate) async fn ask(
        &self,
        kind: &str,
        request: Value,
        timeout: Duration,
    ) -> Result<Value, StandInError> {
        let (id, receiver) = {
            let mut state = self.lock();
            let id = state.next_id;
            state.next_id += 1;
            let queued = state
                .queued
                .get_mut(kind)
                .and_then(|answers| answers.pop_front());
            if let Some(answer) = queued {
                log::info!("understudy: {kind} stand-in answered from the queue");
                state.requests.push(Record {
                    id,
                    kind: kind.to_owned(),
                    request,
                    status: Status::Answered(answer.clone()),
                });
                return Ok(answer);
            }
            let (sender, receiver) = oneshot::channel();
            state.requests.push(Record {
                id,
                kind: kind.to_owned(),
                request,
                status: Status::Pending(sender),
            });
            (id, receiver)
        };
        log::info!("understudy: {kind} stand-in waits for an answer (request {id})");
        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(answer)) => Ok(answer),
            Ok(Err(_)) => Err(StandInError::Reset {
                kind: kind.to_owned(),
            }),
            Err(_) => {
                if let Some(record) = self.lock().requests.iter_mut().find(|r| r.id == id) {
                    // A response that arrived with the deadline already won.
                    if let Status::Answered(answer) = &record.status {
                        return Ok(answer.clone());
                    }
                    record.status = Status::Unanswered;
                }
                Err(StandInError::Unanswered {
                    kind: kind.to_owned(),
                })
            }
        }
    }

    /// Queues an answer for the next request of `kind`.
    pub(crate) fn queue(&self, kind: String, answer: Value) {
        self.lock()
            .queued
            .entry(kind)
            .or_default()
            .push_back(answer);
    }

    /// Answers the waiting request `id`.
    pub(crate) fn respond(&self, id: u64, answer: Value) -> Result<(), RespondError> {
        let mut state = self.lock();
        let record = state
            .requests
            .iter_mut()
            .find(|record| record.id == id)
            .ok_or(RespondError::NoRequest)?;
        match std::mem::replace(&mut record.status, Status::Answered(answer.clone())) {
            Status::Pending(sender) => {
                // The app stopped waiting only if its own task was dropped.
                let _ = sender.send(answer);
                Ok(())
            }
            previous => {
                record.status = previous;
                Err(RespondError::NotPending)
            }
        }
    }

    /// Drops every queued answer and recorded request; waiting requests fail.
    pub(crate) fn reset(&self) {
        let mut state = self.lock();
        state.queued.clear();
        state.requests.clear();
    }

    /// Recorded requests, oldest first, and how many answers wait per kind.
    pub(crate) fn describe(&self) -> Value {
        let state = self.lock();
        let requests: Vec<Value> = state
            .requests
            .iter()
            .map(|record| {
                let (status, answer) = match &record.status {
                    Status::Pending(_) => ("pending", Value::Null),
                    Status::Answered(answer) => ("answered", answer.clone()),
                    Status::Unanswered => ("unanswered", Value::Null),
                };
                json!({
                    "id": record.id,
                    "kind": record.kind,
                    "request": record.request,
                    "status": status,
                    "answer": answer,
                })
            })
            .collect();
        let queued: HashMap<&str, usize> = state
            .queued
            .iter()
            .filter(|(_, answers)| !answers.is_empty())
            .map(|(kind, answers)| (kind.as_str(), answers.len()))
            .collect();
        json!({ "requests": requests, "queued": queued })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        // A panic while holding the lock leaves plain data, still consistent.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RespondError {
    NoRequest,
    NotPending,
}

/// The page's way to ask: `window.__understudyStandIns.answer(kind, request)`.
#[tauri::command]
pub(crate) async fn stand_in<R: Runtime>(
    app: AppHandle<R>,
    kind: String,
    request: Value,
) -> Result<Value, StandInError> {
    let stand_ins = stand_ins(&app).ok_or(StandInError::Unavailable)?;
    stand_ins.ask(&kind, request, UNANSWERED_TIMEOUT).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap()
    }

    #[test]
    fn queued_answers_go_to_requests_of_their_kind_in_order() {
        runtime().block_on(async {
            let stand_ins = StandIns::default();
            stand_ins.queue("dialog.open".into(), json!(["/a"]));
            stand_ins.queue("dialog.open".into(), Value::Null);
            stand_ins.queue("dialog.save".into(), json!("/b"));
            let timeout = Duration::from_millis(50);
            let open = json!({ "multiple": true });
            assert_eq!(
                stand_ins
                    .ask("dialog.open", open.clone(), timeout)
                    .await
                    .unwrap(),
                json!(["/a"])
            );
            assert_eq!(
                stand_ins.ask("dialog.open", open, timeout).await.unwrap(),
                Value::Null
            );
            let description = stand_ins.describe();
            assert_eq!(description["queued"], json!({ "dialog.save": 1 }));
            assert_eq!(description["requests"][0]["status"], "answered");
            assert_eq!(description["requests"][0]["request"]["multiple"], true);
            assert_eq!(description["requests"][1]["answer"], Value::Null);
        });
    }

    #[test]
    fn a_request_without_an_answer_waits_for_a_response() {
        runtime().block_on(async {
            let stand_ins = Arc::new(StandIns::default());
            let asking = {
                let stand_ins = stand_ins.clone();
                tokio::spawn(async move {
                    stand_ins
                        .ask(
                            "dialog.message",
                            json!({ "message": "Sure?" }),
                            UNANSWERED_TIMEOUT,
                        )
                        .await
                })
            };
            let id = loop {
                let description = stand_ins.describe();
                if let Some(id) = description["requests"][0]["id"].as_u64() {
                    assert_eq!(description["requests"][0]["status"], "pending");
                    break id;
                }
                tokio::task::yield_now().await;
            };
            assert_eq!(
                stand_ins.respond(id + 1, json!(true)),
                Err(RespondError::NoRequest)
            );
            stand_ins.respond(id, json!(true)).unwrap();
            assert_eq!(asking.await.unwrap().unwrap(), json!(true));
            assert_eq!(
                stand_ins.respond(id, json!(false)),
                Err(RespondError::NotPending)
            );
            assert_eq!(stand_ins.describe()["requests"][0]["answer"], json!(true));
        });
    }

    #[test]
    fn an_unanswered_request_fails_after_the_timeout() {
        runtime().block_on(async {
            let stand_ins = StandIns::default();
            let error = stand_ins
                .ask("dialog.save", json!({}), Duration::from_millis(20))
                .await
                .unwrap_err();
            assert_eq!(error.code(), "understudy/stand-in-unanswered");
            assert_eq!(stand_ins.describe()["requests"][0]["status"], "unanswered");
            assert_eq!(
                stand_ins.respond(0, json!("/x")),
                Err(RespondError::NotPending)
            );
        });
    }

    #[test]
    fn a_reset_fails_waiting_requests_and_forgets_queued_answers() {
        runtime().block_on(async {
            let stand_ins = Arc::new(StandIns::default());
            stand_ins.queue("dialog.save".into(), json!("/x"));
            let asking = {
                let stand_ins = stand_ins.clone();
                tokio::spawn(async move {
                    stand_ins
                        .ask("dialog.open", json!({}), UNANSWERED_TIMEOUT)
                        .await
                })
            };
            while stand_ins.describe()["requests"]
                .as_array()
                .unwrap()
                .is_empty()
            {
                tokio::task::yield_now().await;
            }
            stand_ins.reset();
            assert_eq!(
                asking.await.unwrap().unwrap_err().code(),
                "understudy/stand-in-reset"
            );
            assert_eq!(
                stand_ins.describe(),
                json!({ "requests": [], "queued": {} })
            );
        });
    }

    #[test]
    fn answers_are_read_as_the_type_the_app_expects() {
        runtime().block_on(async {
            let stand_ins = StandIns::default();
            stand_ins.queue("dialog.open".into(), json!(["/a", "/b"]));
            let paths: Option<Vec<std::path::PathBuf>> = stand_ins
                .answer("dialog.open", &json!({ "multiple": true }))
                .await
                .unwrap();
            assert_eq!(paths.unwrap().len(), 2);
            stand_ins.queue("dialog.save".into(), json!(42));
            let error = stand_ins
                .answer::<Option<String>>("dialog.save", &json!({}))
                .await
                .unwrap_err();
            assert_eq!(error.code(), "understudy/stand-in-invalid");
        });
    }
}
