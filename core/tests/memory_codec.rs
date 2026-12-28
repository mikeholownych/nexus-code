//! Compact JSON.stringify fixtures in the field order specified by memory_v1.
use harness_core::memory::{FactTier, MemoryCandidate, SessionDigest, WorkingState};

const FACT: &str = concat!(
    r#"{"id":"0123456789abcdef0123456789abcdef","category":"build_env","scope_paths":["**/*.rs","src/?x"],"statement":"Run cargo check 🦀","source":"user_explicit","confidence":1,"pinned":false,"tokens":12,"created_at":"2024-02-29T00:00:00.000Z","last_used_at":"2024-02-29T00:00:00.000Z","use_count":0,"supersedes":null}"#,
    "\n"
);
const STATE: &str = concat!(
    r#"{"session_id":"s1","active_goal":null,"modified_files":["src/main.rs"],"verified_invariants":["check-1"],"failed_attempts":[],"next_step":null,"tokens":0}"#,
    "\n"
);
const DIGEST: &str = concat!(
    r#"{"session_id":"s1","timestamp":"2025-01-01T01:02:03.004Z","branch":null,"summary":"Build \"ok\"","touched_paths":[],"promoted_fact_ids":[],"tokens":1}"#,
    "\n"
);
const BOUND_DIGEST: &str = concat!(
    r#"{"session_id":"s1","timestamp":"2025-01-01T01:02:03.004Z","branch":null,"summary":"Build \"ok\"","touched_paths":[],"promoted_fact_ids":[],"tokens":1,"store_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#,
    "\n"
);
const CANDIDATE: &str = concat!(
    r#"{"child_id":"c","attempt_id":"a","snapshot_id":"s","category":"user_correction","scope_paths":[],"statement":"Use café","evidence_ref":"check-1","confidence":0.75}"#,
    "\n"
);

#[test]
fn canonical_records_round_trip() {
    let facts = FactTier::Project.decode(FACT.as_bytes()).unwrap();
    assert_eq!(FactTier::Project.encode(&facts).unwrap(), FACT.as_bytes());
    assert_eq!(
        WorkingState::decode(STATE.as_bytes())
            .unwrap()
            .encode()
            .unwrap(),
        STATE.as_bytes()
    );
    assert_eq!(
        SessionDigest::decode(DIGEST.as_bytes())
            .unwrap()
            .encode()
            .unwrap(),
        DIGEST.as_bytes()
    );
    assert_eq!(
        SessionDigest::decode(BOUND_DIGEST.as_bytes())
            .unwrap()
            .encode()
            .unwrap(),
        BOUND_DIGEST.as_bytes()
    );
    assert_eq!(
        MemoryCandidate::decode(CANDIDATE.as_bytes())
            .unwrap()
            .encode()
            .unwrap(),
        CANDIDATE.as_bytes()
    );
}

#[test]
fn reject_missing_explicit_nulls_duplicate_keys_and_malformed_bytes() {
    for invalid in [
        STATE.replace(r#""active_goal":null,"#, ""),
        STATE.replace(r#""next_step":null,"#, ""),
        STATE.replace(r#""tokens":0"#, r#""tokens":0,"tokens":0"#),
        STATE.replace(r#""tokens":0"#, r#""tokens":0,"extra":1"#),
        STATE.replace(r#""tokens":0"#, r#""tokens":"0""#),
        STATE.replace("s1", r"\ud800"),
        STATE.replace("s1", r"bad\u0000id"),
        format!("\u{feff}{STATE}"),
        STATE.trim_end().to_owned(),
        format!("{STATE}\n"),
        format!("{STATE}{STATE}"),
        format!("[{}]\n", STATE.trim_end()),
    ] {
        assert!(WorkingState::decode(invalid.as_bytes()).is_err());
    }
    let mut invalid = STATE.as_bytes().to_vec();
    invalid[3] = 0xff;
    assert!(WorkingState::decode(&invalid).is_err());
    assert!(SessionDigest::decode(DIGEST.replace(r#""branch":null,"#, "").as_bytes()).is_err());
    assert!(
        SessionDigest::decode(
            BOUND_DIGEST
                .replace(&"a".repeat(64), &"A".repeat(64))
                .as_bytes()
        )
        .is_err()
    );
    assert!(
        FactTier::Project
            .decode(FACT.replace(r#","supersedes":null"#, "").as_bytes())
            .is_err()
    );
}

#[test]
fn jsonl_checks_every_record_and_preserves_line_numbers() {
    let tier = FactTier::Project;
    assert!(tier.decode(b"").unwrap().is_empty());
    assert!(tier.encode(&[]).unwrap().is_empty());
    let other = FACT.replace(
        "0123456789abcdef0123456789abcdef",
        "abcdef0123456789abcdef0123456789",
    );
    let pair = format!("{FACT}{other}");
    assert_eq!(
        tier.encode(&tier.decode(pair.as_bytes()).unwrap()).unwrap(),
        pair.as_bytes()
    );
    for bad in ["\n", FACT, "{}\n", "[]\n", "bad"] {
        let error = tier.decode(format!("{FACT}{bad}").as_bytes()).unwrap_err();
        assert!(error.starts_with("line 2:"));
    }
    let verified = FACT
        .replace("user_explicit", "verified_fix")
        .replace("confidence\":1", "confidence\":0.9");
    assert!(tier.decode(verified.as_bytes()).is_ok());
    assert!(FactTier::User.decode(verified.as_bytes()).is_err());
}

#[test]
fn reject_unsafe_paths_ids_and_invalid_calendar_times() {
    for glob in [
        "../x",
        "/etc",
        "D:/x",
        "a//b",
        "./x",
        "!x",
        "a**",
        "a/[x]",
        "a\\b",
        "a/(x)",
        "a\u{2028}b",
        "a\u{2029}b",
        "a\u{90}b",
    ] {
        let invalid = CANDIDATE.replace("[]", &serde_json::to_string(&[glob]).unwrap());
        assert!(MemoryCandidate::decode(invalid.as_bytes()).is_err());
    }
    for name in ["CON", "lpt1", "a.b", "é", "", &"a".repeat(129)] {
        assert!(WorkingState::decode(STATE.replace("s1", name).as_bytes()).is_err());
    }
    for date in ["2023-02-29", "2024-04-31", "2024-13-01", "2024-00-00"] {
        // Equal dates isolate the calendar check from chronological ordering.
        let invalid = FACT.replace("2024-02-29", date);
        assert!(FactTier::Project.decode(invalid.as_bytes()).is_err());
    }
    let march = FACT.replace("2024-02-29", "2024-03-01");
    assert!(FactTier::Project.decode(march.as_bytes()).is_ok());
    let reversed = FACT.replacen("2024-02-29", "2024-03-01", 1);
    assert!(FactTier::Project.decode(reversed.as_bytes()).is_err());
    for time in [
        "24:00:00.000Z",
        "01:60:00.000Z",
        "01:00:01Z",
        "01:00:01.000+00:00",
    ] {
        assert!(SessionDigest::decode(DIGEST.replace("01:02:03.004Z", time).as_bytes()).is_err());
    }
    for invalid in [
        STATE.replace("src/main.rs", "../x"),
        STATE.replace("src/main.rs", r#"a","a"#),
        STATE.replace("[]", r#"["a","b","c","d","e","f"]"#),
    ] {
        assert!(WorkingState::decode(invalid.as_bytes()).is_err());
    }
}

#[test]
fn node_number_and_escaping_parity() {
    use std::process::Command;
    let script = r#"const candidate = JSON.parse(process.argv[1]);
    for (const confidence of [0, 1, 0.9, 0.000001, 1.23456789e-6, 1e-7, Number.MIN_VALUE, 0.12345678901234568]) {
        console.log(JSON.stringify({...candidate, statement:'a "quote" and 🦀', confidence}));
    }"#;
    let output = Command::new("node")
        .args(["-e", script, CANDIDATE])
        .output()
        .unwrap();
    assert!(output.status.success());
    let mut count = 0;
    for line in output.stdout.split_inclusive(|&b| b == b'\n') {
        assert_eq!(
            MemoryCandidate::decode(line).unwrap().encode().unwrap(),
            line
        );
        count += 1;
    }
    assert_eq!(count, 8);
    for bad in [
        "1.1",
        "-1",
        "null",
        "false",
        r#""0.75""#,
        "NaN",
        "1e999",
        "1e-999",
    ] {
        assert!(MemoryCandidate::decode(CANDIDATE.replace("0.75", bad).as_bytes()).is_err());
    }
}

#[test]
fn serialized_limits_include_escapes_utf8_and_final_lf() {
    for delta in [-1isize, 0, 1] {
        let mut state = WorkingState::decode(STATE.as_bytes()).unwrap();
        state.next_step = Some("🦀\"".into());
        let padding = WorkingState::MAX_BYTES.checked_add_signed(delta).unwrap()
            - state.encode().unwrap().len();
        state
            .next_step
            .as_mut()
            .unwrap()
            .push_str(&"a".repeat(padding));
        assert_eq!(state.encode().is_ok(), delta <= 0);
        let line = serde_json::to_string(&state).unwrap() + "\n";
        assert_eq!(WorkingState::decode(line.as_bytes()).is_ok(), delta <= 0);
        for (line, needle, max) in [
            (DIGEST, "Build", 1536usize),
            (CANDIDATE, "check-1", 2048usize),
        ] {
            let padded = line.replace(
                needle,
                &"x".repeat(max.checked_add_signed(delta).unwrap() - line.len() + needle.len()),
            );
            let ok = if max == 1536 {
                SessionDigest::decode(padded.as_bytes()).is_ok()
            } else {
                MemoryCandidate::decode(padded.as_bytes()).is_ok()
            };
            assert_eq!(ok, delta <= 0);
        }
        for tier in [FactTier::User, FactTier::Project] {
            let n = tier.max_bytes().checked_add_signed(delta).unwrap();
            let count = n / FACT.len();
            let mut file = String::new();
            for i in 0..count {
                let mut fact =
                    FACT.replace("0123456789abcdef0123456789abcdef", &format!("{i:032x}"));
                if i == 0 {
                    fact = fact.replace("Run", &"x".repeat(3 + n % FACT.len()));
                }
                file.push_str(&fact);
            }
            assert_eq!(file.len(), n);
            assert_eq!(tier.decode(file.as_bytes()).is_ok(), delta <= 0);
        }
    }
}

#[test]
fn candidate_limits_count_scalars_and_reject_nonfinite_confidence() {
    let mut candidate = MemoryCandidate::decode(CANDIDATE.as_bytes()).unwrap();
    candidate.statement = "🦀".repeat(400);
    assert!(candidate.encode().is_ok());
    candidate.statement.push('x');
    assert!(candidate.encode().is_err());
    candidate.statement = "ok".into();
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -0.5, 1.01] {
        candidate.confidence = value;
        assert!(candidate.encode().is_err());
    }
}
