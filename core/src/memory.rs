//! memory_v1 wire codec. Use the bounded decode/encode methods at trust boundaries.
//! These records grant no authority. The sidecar owns persistence and verification.
use serde::{Deserialize, Deserializer, Serialize, Serializer, de::DeserializeOwned};
use serde_json::value::RawValue;
use std::collections::HashSet;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Architecture,
    BuildEnv,
    UserCorrection,
    Invariant,
    Pitfall,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    UserExplicit,
    VerifiedFix,
    SubagentDistilled,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemoryFact {
    pub id: String,
    pub category: Category,
    pub scope_paths: Vec<String>,
    pub statement: String,
    pub source: Source,
    #[serde(
        deserialize_with = "parse_confidence",
        serialize_with = "write_confidence"
    )]
    pub confidence: f64,
    pub pinned: bool,
    pub tokens: u32,
    pub created_at: String,
    pub last_used_at: String,
    pub use_count: u32,
    #[serde(deserialize_with = "required_nullable")]
    pub supersedes: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkingState {
    pub session_id: String,
    #[serde(deserialize_with = "required_nullable")]
    pub active_goal: Option<String>,
    pub modified_files: Vec<String>,
    pub verified_invariants: Vec<String>,
    pub failed_attempts: Vec<String>,
    #[serde(deserialize_with = "required_nullable")]
    pub next_step: Option<String>,
    pub tokens: u32,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionDigest {
    pub session_id: String,
    pub timestamp: String,
    #[serde(deserialize_with = "required_nullable")]
    pub branch: Option<String>,
    pub summary: String,
    pub touched_paths: Vec<String>,
    pub promoted_fact_ids: Vec<String>,
    pub tokens: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemoryCandidate {
    pub child_id: String,
    pub attempt_id: String,
    pub snapshot_id: String,
    pub category: Category,
    pub scope_paths: Vec<String>,
    pub statement: String,
    pub evidence_ref: String,
    #[serde(
        deserialize_with = "parse_confidence",
        serialize_with = "write_confidence"
    )]
    pub confidence: f64,
}

// Serde normally supplies None for a missing Option field. A custom decoder
// makes absence an error while still accepting an explicit JSON null.
fn required_nullable<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    Option::deserialize(d)
}

fn parse_confidence<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    let raw = Box::<RawValue>::deserialize(d)?;
    raw.get()
        .parse::<f64>()
        .ok()
        .filter(|x| (0.0..=1.0).contains(x))
        .ok_or_else(|| serde::de::Error::custom("invalid confidence"))
}

fn write_confidence<S: Serializer>(value: &f64, s: S) -> Result<S::Ok, S::Error> {
    if !(0.0..=1.0).contains(value) {
        return Err(serde::ser::Error::custom("invalid confidence"));
    }
    // JSON.stringify uses integer endpoints and fixed notation down to 1e-6.
    if *value == 0.0 || *value == 1.0 {
        return s.serialize_u8(*value as u8);
    }
    let mut digits = serde_json::to_string(value).map_err(serde::ser::Error::custom)?;
    if let Some(mantissa) = digits.strip_suffix("e-6") {
        digits = format!("0.00000{}", mantissa.replace('.', ""));
    }
    RawValue::from_string(digits)
        .map_err(serde::ser::Error::custom)?
        .serialize(s)
}

fn id(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn session_id(s: &str) -> bool {
    let upper = s.to_ascii_uppercase();
    id(s)
        && !matches!(upper.as_str(), "CON" | "NUL" | "AUX" | "PRN")
        && !matches!(
            upper.as_bytes(),
            [b'C', b'O', b'M', b'1'..=b'9'] | [b'L', b'P', b'T', b'1'..=b'9']
        )
}

fn hidden_format(c: char) -> bool {
    // Unicode format controls (Cf) plus tag characters, except the ZWJ/ZWNJ joiners used by ordinary text.
    if matches!(c, '\u{200C}' | '\u{200D}') {
        return false;
    }
    matches!(
        c,
        '\u{00AD}'
            | '\u{0600}'..='\u{0605}'
            | '\u{061C}'
            | '\u{06DD}'
            | '\u{070F}'
            | '\u{0890}'..='\u{0891}'
            | '\u{08E2}'
            | '\u{180E}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}'
            | '\u{FEFF}'
            | '\u{FFF9}'..='\u{FFFB}'
            | '\u{110BD}'
            | '\u{110CD}'
            | '\u{13430}'..='\u{1343F}'
            | '\u{1BCA0}'..='\u{1BCA3}'
            | '\u{1D173}'..='\u{1D17A}'
            | '\u{E0000}'..='\u{E007F}'
    )
}

fn text(s: &str) -> bool {
    !s.trim().is_empty() && !s.chars().any(|c| c.is_control() || hidden_format(c))
}

fn timestamp(s: &str) -> bool {
    if s.len() != 24
        || !s.bytes().zip(b"0000-00-00T00:00:00.000Z").all(|(b, &c)| {
            if c == b'0' {
                b.is_ascii_digit()
            } else {
                b == c
            }
        })
    {
        return false;
    }
    // The shape check above guarantees ASCII digit slices.
    let year = s[..4].parse::<u32>().unwrap();
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let days = match &s[5..7] {
        "02" => {
            if leap {
                29
            } else {
                28
            }
        }
        "04" | "06" | "09" | "11" => 30,
        "01" | "03" | "05" | "07" | "08" | "10" | "12" => 31,
        _ => return false,
    };
    (1..=days).contains(&s[8..10].parse::<u32>().unwrap())
        && &s[11..13] < "24"
        && &s[14..16] < "60"
        && &s[17..19] < "60"
}

fn relative(path: &str) -> bool {
    text(path)
        && !path.contains('\\')
        && !matches!(path.as_bytes(), [b'a'..=b'z' | b'A'..=b'Z', b':', ..])
        && path.split('/').all(|c| !matches!(c, "" | "." | ".."))
}

// Apply cli/src/rules/scope.ts globError in addition to memory's ban on C1 controls.
fn scopes(paths: &[String]) -> bool {
    paths.len() <= 64
        && paths.windows(2).all(|p| p[0] < p[1])
        && paths.iter().all(|p| {
            p.len() <= 512
                && relative(p)
                && !p.starts_with('!')
                && !p.contains(['\u{2028}', '\u{2029}', '[', ']', '{', '}', '(', ')'])
                && p.split('/').all(|c| c == "**" || !c.contains("**"))
        })
}

fn distinct(items: &[String], valid: fn(&str) -> bool) -> bool {
    let mut seen = HashSet::new();
    items.iter().all(|s| valid(s) && seen.insert(s))
}

trait Record: Serialize + DeserializeOwned {
    fn valid(&self) -> bool;
}

impl Record for MemoryFact {
    fn valid(&self) -> bool {
        id(&self.id)
            && scopes(&self.scope_paths)
            && text(&self.statement)
            && self.statement.chars().count() <= 400
            && timestamp(&self.created_at)
            && timestamp(&self.last_used_at)
            && self.created_at <= self.last_used_at
            && self
                .supersedes
                .as_ref()
                .is_none_or(|old| id(old) && old != &self.id)
    }
}

impl Record for WorkingState {
    fn valid(&self) -> bool {
        session_id(&self.session_id)
            && self.active_goal.as_deref().is_none_or(text)
            && self.next_step.as_deref().is_none_or(text)
            && self.modified_files.len() <= 15
            && distinct(&self.modified_files, relative)
            && distinct(&self.verified_invariants, id)
            && self.failed_attempts.len() <= 5
            && self.failed_attempts.iter().all(|s| text(s))
    }
}

impl Record for SessionDigest {
    fn valid(&self) -> bool {
        session_id(&self.session_id)
            && timestamp(&self.timestamp)
            && self.branch.as_deref().is_none_or(text)
            && text(&self.summary)
            && distinct(&self.touched_paths, relative)
            && distinct(&self.promoted_fact_ids, id)
            && self.store_id.as_deref().is_none_or(|value| {
                value.len() == 64
                    && value
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
    }
}

impl Record for MemoryCandidate {
    fn valid(&self) -> bool {
        id(&self.child_id)
            && id(&self.attempt_id)
            && id(&self.snapshot_id)
            && scopes(&self.scope_paths)
            && text(&self.statement)
            && self.statement.chars().count() <= 400
            && text(&self.evidence_ref)
    }
}

// Never include untrusted field values in diagnostics.
fn encode_line(record: &impl Record, limit: usize) -> Result<Vec<u8>, &'static str> {
    if !record.valid() {
        return Err("invalid memory fields");
    }
    // Bound the allocation even for a large in-memory record supplied by a caller.
    let mut line = vec![0; limit];
    let mut remaining = line.as_mut_slice();
    serde_json::to_writer(&mut remaining, record).map_err(|error| {
        if error.is_io() {
            "memory byte limit exceeded"
        } else {
            "invalid memory encoding"
        }
    })?;
    let used = limit - remaining.len();
    if used == limit {
        return Err("memory byte limit exceeded");
    }
    line.truncate(used);
    line.push(b'\n');
    Ok(line)
}

fn decode_line<T: Record>(bytes: &[u8], limit: usize) -> Result<T, &'static str> {
    if bytes.len() > limit {
        return Err("memory byte limit exceeded");
    }
    let record = serde_json::from_slice(bytes).map_err(|_| "invalid memory JSON")?;
    // Require object form, field order, scalar spelling and exactly one LF.
    if encode_line(&record, limit)? != bytes {
        return Err("noncanonical memory JSON");
    }
    Ok(record)
}

macro_rules! single_record {
    ($ty:ty, $limit:expr) => {
        impl $ty {
            pub const MAX_BYTES: usize = $limit;
            pub fn decode(bytes: &[u8]) -> Result<Self, &'static str> {
                decode_line(bytes, Self::MAX_BYTES)
            }
            pub fn encode(&self) -> Result<Vec<u8>, &'static str> {
                encode_line(self, Self::MAX_BYTES)
            }
        }
    };
}
single_record!(WorkingState, 4096);
single_record!(SessionDigest, 1536);
single_record!(MemoryCandidate, 2048);

#[derive(Debug, Clone, Copy)]
pub enum FactTier {
    User,
    Project,
}

impl FactTier {
    pub fn max_bytes(self) -> usize {
        match self {
            Self::User => 4096,
            Self::Project => 16384,
        }
    }

    fn check(self, fact: &MemoryFact) -> Result<(), &'static str> {
        if matches!(self, Self::User) && !matches!(fact.source, Source::UserExplicit) {
            return Err("user facts require explicit provenance");
        }
        Ok(())
    }

    pub fn decode(self, bytes: &[u8]) -> Result<Vec<MemoryFact>, String> {
        if bytes.len() > self.max_bytes() {
            return Err("fact file exceeds byte limit".into());
        }
        let mut seen = HashSet::new();
        let mut facts = Vec::new();
        for (i, line) in bytes.split_inclusive(|&b| b == b'\n').enumerate() {
            let at = |reason: &str| format!("line {}: {reason}", i + 1);
            let fact: MemoryFact = decode_line(line, self.max_bytes()).map_err(at)?;
            self.check(&fact).map_err(at)?;
            if !seen.insert(fact.id.clone()) {
                return Err(at("duplicate fact ID"));
            }
            facts.push(fact);
        }
        Ok(facts)
    }

    pub fn encode(self, facts: &[MemoryFact]) -> Result<Vec<u8>, &'static str> {
        let mut seen = HashSet::new();
        let mut bytes = Vec::new();
        for fact in facts {
            self.check(fact)?;
            if !seen.insert(&fact.id) {
                return Err("duplicate fact ID");
            }
            bytes.extend(encode_line(fact, self.max_bytes() - bytes.len())?);
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_and_identifier_boundaries() {
        assert!(timestamp("2000-02-29T23:59:59.999Z"));
        assert!(!timestamp("1900-02-29T23:59:59.999Z"));
        assert!(!timestamp("2025-01-01T00:00:01.00é"));
        assert!(id(&"a".repeat(128)));
        assert!(!id(&"a".repeat(129)));
        assert!(session_id("com10"));
        assert!(!session_id("CoM9"));
    }

    #[test]
    fn hidden_format_policy_allows_joiners() {
        assert!(text("Family 👨\u{200D}👩\u{200D}👧 guidance"));
        assert!(text("خواندن\u{200C}نوشتن"));
        assert!(!text("bidi \u{202E}override"));
        assert!(!text("tag \u{E0041}character"));
        assert!(!text("zero \u{200B}space"));
        assert!(!text("word \u{2060}joiner"));
    }

    #[test]
    fn scope_requires_sorted_unique_patterns_and_byte_limits() {
        assert!(scopes(&[]));
        assert!(scopes(&["**/a".into(), "a/?".into()]));
        assert!(!scopes(&["z".into(), "a".into()]));
        assert!(!scopes(&["a".into(), "a".into()]));
        assert!(scopes(&["é".repeat(256)]));
        assert!(!scopes(&["é".repeat(257)]));
        let paths: Vec<_> = (0..65).map(|n| format!("path-{n:02}")).collect();
        assert!(scopes(&paths[..64]));
        assert!(!scopes(&paths));
    }
}
