//! Relay of worker events to the app window, with a ring buffer so a reloaded window can catch up.

use serde::Serialize;
use serde_json::Value;
use std::collections::VecDeque;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RelayedEvent {
    pub id: u64,
    pub topic: String,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct EventsSince {
    pub events: Vec<RelayedEvent>,
    /// True when events after the requested id were already dropped: the window must resync fully.
    pub reset: bool,
}

pub struct EventLog {
    capacity: usize,
    next_id: u64,
    items: VecDeque<RelayedEvent>,
}

impl EventLog {
    /// Creates an empty log that keeps at most `capacity` events; event ids start at 1.
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            next_id: 1,
            items: VecDeque::new(),
        }
    }

    /// Adds an event with the next id and returns it; the oldest events are dropped when the log is full.
    pub fn push(&mut self, topic: String, payload: Value) -> RelayedEvent {
        let event = RelayedEvent {
            id: self.next_id,
            topic,
            payload,
        };
        self.next_id += 1;
        self.items.push_back(event.clone());
        while self.items.len() > self.capacity {
            self.items.pop_front();
        }
        event
    }

    /// Returns the events after the given id. When some of those were already dropped, it returns
    /// all kept events and sets `reset`, so the window knows it must load everything again.
    pub fn since(&self, after: u64) -> EventsSince {
        let Some(oldest) = self.items.front().map(|e| e.id) else {
            return EventsSince {
                events: Vec::new(),
                reset: false,
            };
        };
        let reset = after.saturating_add(1) < oldest;
        let events = self
            .items
            .iter()
            .filter(|e| reset || e.id > after)
            .cloned()
            .collect();
        EventsSince { events, reset }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_events_and_returns_those_after_an_id() {
        let mut log = EventLog::new(10);
        log.push("a".into(), json!(1));
        log.push("b".into(), json!(2));
        log.push("c".into(), json!(3));
        let since = log.since(1);
        assert!(!since.reset);
        assert_eq!(
            since.events.iter().map(|e| e.id).collect::<Vec<_>>(),
            vec![2, 3]
        );
        assert!(log.since(3).events.is_empty());
    }

    #[test]
    fn asks_for_a_full_resync_when_events_were_dropped() {
        let mut log = EventLog::new(2);
        for i in 0..5 {
            log.push("t".into(), json!(i));
        }
        let since = log.since(1);
        assert!(since.reset);
        assert_eq!(
            since.events.iter().map(|e| e.id).collect::<Vec<_>>(),
            vec![4, 5]
        );
        assert!(!log.since(3).reset);
    }

    #[test]
    fn an_empty_log_needs_no_resync() {
        let log = EventLog::new(2);
        assert_eq!(
            log.since(7),
            EventsSince {
                events: vec![],
                reset: false
            }
        );
    }
}
