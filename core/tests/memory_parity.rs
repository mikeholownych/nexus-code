//! The sidecar and worker consume these exact bytes independently.
use harness_core::memory::{FactTier, MemoryCandidate, SessionDigest, WorkingState};
use serde::Deserialize;

#[derive(Deserialize)]
struct Fixture {
    kind: String,
    valid: bool,
    wire: String,
}

#[test]
fn sidecar_and_worker_share_canonical_memory_records() {
    let cases: Vec<Fixture> =
        serde_json::from_str(include_str!("fixtures/memory_v1.json")).unwrap();
    assert_eq!(cases.len(), 36);
    for (index, case) in cases.iter().enumerate() {
        let bytes = case.wire.as_bytes();
        let result = match case.kind.as_str() {
            "project" | "user" => {
                let tier = if case.kind == "user" {
                    FactTier::User
                } else {
                    FactTier::Project
                };
                tier.decode(bytes)
                    .ok()
                    .map(|facts| tier.encode(&facts).unwrap())
            }
            "working" => WorkingState::decode(bytes)
                .ok()
                .map(|x| x.encode().unwrap()),
            "digest" => SessionDigest::decode(bytes)
                .ok()
                .map(|x| x.encode().unwrap()),
            "candidate" => MemoryCandidate::decode(bytes)
                .ok()
                .map(|x| x.encode().unwrap()),
            other => panic!("unknown fixture type {other}"),
        };
        assert_eq!(
            result.as_deref(),
            case.valid.then_some(bytes),
            "case {index}"
        );
    }
}
