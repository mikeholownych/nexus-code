//! Bounded display state for a single selected delegate. Wire data is untrusted.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const MAX_EVENTS: usize = 128;
pub const MAX_BYTES: usize = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChildKey {
    pub session: String,
    pub parent: String,
    pub child: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChildEvent {
    #[serde(flatten)]
    pub key: ChildKey,
    pub seq: u64,
    pub kind: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChildSnapshot {
    #[serde(flatten)]
    pub key: ChildKey,
    pub seq: u64,
    pub lost: bool,
    pub events: Vec<ChildEvent>,
    pub decisions: BTreeMap<String, String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ChildDetail {
    pub key: ChildKey,
    pub seq: u64,
    pub lost: bool,
    pub needs_snapshot: bool,
    pub events: Vec<ChildEvent>,
    pub decisions: BTreeMap<String, String>,
}

impl ChildDetail {
    pub fn new(key: ChildKey) -> Self {
        Self {
            key,
            seq: 0,
            lost: false,
            needs_snapshot: true,
            events: Vec::new(),
            decisions: BTreeMap::new(),
        }
    }

    /// Returns true when a fresh snapshot should be requested.
    pub fn event(&mut self, event: ChildEvent) -> bool {
        if event.key != self.key || event.seq <= self.seq || !valid_event(&event) {
            return false;
        }
        if self.needs_snapshot {
            return false;
        }
        if event.seq != self.seq + 1 {
            let request = !self.needs_snapshot;
            self.lost = true;
            self.needs_snapshot = true;
            return request;
        }
        self.seq = event.seq;
        if matches!(
            event.kind.as_str(),
            "rules" | "inputs" | "gate" | "waiver" | "approval" | "status"
        ) {
            self.decisions
                .insert(event.kind.clone(), event.text.clone());
        }
        if event.kind == "progress" && self.events.last().is_some_and(|e| e.kind == "progress") {
            self.events.pop();
            self.lost = true;
        }
        self.events.push(event);
        while self.events.len() > MAX_EVENTS
            || serde_json::to_vec(&self.events).map_or(true, |v| v.len() > MAX_BYTES)
        {
            self.events.remove(0);
            self.lost = true;
        }
        false
    }

    pub fn snapshot(&mut self, snap: ChildSnapshot) -> bool {
        if snap.key != self.key
            || snap.seq < self.seq
            || snap.events.len() > MAX_EVENTS
            || serde_json::to_vec(&snap).map_or(true, |v| v.len() > MAX_BYTES)
            || snap.decisions.len() > 6
            || snap.decisions.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "rules" | "inputs" | "gate" | "waiver" | "approval" | "status"
                )
            })
            || snap.decisions.values().any(|v| v.len() > 2048)
            || snap
                .events
                .iter()
                .any(|e| e.key != self.key || !valid_event(e) || e.seq > snap.seq)
            || snap.events.windows(2).any(|w| w[0].seq >= w[1].seq)
        {
            return false;
        }
        self.seq = snap.seq;
        self.lost |= snap.lost;
        self.events = snap.events;
        self.decisions = snap.decisions;
        self.needs_snapshot = false;
        true
    }
}

fn valid_event(e: &ChildEvent) -> bool {
    e.seq > 0
        && e.text.len() <= 2048
        && matches!(
            e.kind.as_str(),
            "progress" | "tool" | "rules" | "inputs" | "gate" | "waiver" | "approval" | "status"
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn key(child: &str) -> ChildKey {
        ChildKey {
            session: "s".into(),
            parent: "p".into(),
            child: child.into(),
        }
    }
    fn event(child: &str, seq: u64) -> ChildEvent {
        ChildEvent {
            key: key(child),
            seq,
            kind: "tool".into(),
            text: "read".into(),
        }
    }
    #[test]
    fn dx3_rejects_other_children_duplicates_and_gaps() {
        let mut state = ChildDetail::new(key("a"));
        assert!(state.snapshot(ChildSnapshot {
            key: key("a"),
            seq: 0,
            lost: false,
            events: vec![],
            decisions: BTreeMap::new()
        }));
        assert!(!state.event(event("b", 1)));
        assert!(!state.event(event("a", 1)));
        assert!(!state.event(event("a", 1)));
        assert!(state.event(event("a", 3)));
        assert_eq!(state.seq, 1);
        assert!(state.lost && state.needs_snapshot);
        let snap = ChildSnapshot {
            key: key("a"),
            seq: 3,
            lost: true,
            events: vec![event("a", 3)],
            decisions: BTreeMap::new(),
        };
        assert!(state.snapshot(snap));
        assert!(!state.needs_snapshot);
        assert!(!state.event(event("a", 4)));
    }
    #[test]
    fn dx3_rejects_mixed_snapshot() {
        let mut state = ChildDetail::new(key("a"));
        assert!(!state.snapshot(ChildSnapshot {
            key: key("a"),
            seq: 1,
            lost: false,
            events: vec![event("b", 1)],
            decisions: BTreeMap::new()
        }));
    }
}
