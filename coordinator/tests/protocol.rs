//! Los ejemplos de `protocol/` son el contrato con el EA: ambos lados los leen.

use coordinator::history::Operation;
use coordinator::panel::{FromPanel, ToPanel};
use coordinator::protocol::{self, FromTerminal, ToTerminal};
use copier_core::*;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

fn round_trip<T: Serialize + DeserializeOwned>(examples: &str) -> Vec<T> {
    let check = |line: &str| {
        let message: T = serde_json::from_str(line).unwrap_or_else(|e| panic!("{e}: {line}"));
        let again: Value = serde_json::to_value(&message).unwrap();
        assert_eq!(again, serde_json::from_str::<Value>(line).unwrap());
        message
    };
    examples.lines().map(check).collect()
}

#[test]
fn terminal_messages_match_the_examples() {
    let messages = round_trip::<FromTerminal>(include_str!("../../protocol/from_terminal.jsonl"));
    let FromTerminal::Snapshot(snapshot) = messages[2].clone() else { panic!() };
    let snapshot = snapshot.into_core().unwrap();
    assert_eq!(snapshot.balance, 10_000_050);
    let position = &snapshot.positions[0];
    assert_eq!((position.id, position.magic), (PositionId(500000001), Magic(i64::MAX as u64)));
    assert_eq!((position.volume, position.sl), (Volume(29_000_000), Price(359_524_000_000)));
    let outcomes = messages[4..6].iter().map(|m| match m {
        FromTerminal::Result(result) => result.outcome(),
        other => panic!("{other:?}"),
    });
    assert_eq!(outcomes.collect::<Vec<_>>(), [Outcome::Done, Outcome::NotSent]);
}

#[test]
fn panel_messages_match_the_examples() {
    round_trip::<FromPanel>(include_str!("../../protocol/from_panel.jsonl"));
    let messages = round_trip::<ToPanel>(include_str!("../../protocol/to_panel.jsonl"));
    let history = messages.into_iter().find_map(|m| if let ToPanel::Reply { data, .. } = m { data } else { None }).unwrap();
    let operations: Vec<Operation> = serde_json::from_value(history.clone()).unwrap();
    assert_eq!(serde_json::to_value(operations).unwrap(), history);
}

#[test]
fn coordinator_messages_match_the_examples() {
    let examples = include_str!("../../protocol/to_terminal.jsonl");
    round_trip::<ToTerminal>(examples);
    let magic = Magic(i64::MAX as u64);
    let position = PositionId(500000001);
    let open = Open {
        symbol: "GOLD".into(),
        side: Side::Sell,
        volume: Volume::lots(0.29),
        sl: Price::new(3615.24),
        tp: Price(0),
        reference: Price::new(3606.05),
        max_deviation: Price::new(0.3),
        filling: Filling::ImmediateOrCancel,
        expires_at: 125_456,
    };
    let commands = [
        Command::Open(open),
        Command::Change { position, sl: Some(Price::new(3600.0)), tp: None },
        Command::Reduce { position, remaining: Volume::lots(0.1) },
        Command::Close { position },
    ];
    let expected = examples.lines().filter(|l| l.contains("\"order\""));
    for ((command, request), expected) in commands.into_iter().zip(1..).zip(expected) {
        let line = protocol::line(&ToTerminal::order(&Order { magic, request, command }));
        assert_eq!(line.trim_end(), expected);
    }
    let tracks = [Track::Position(position), Track::Magic { magic: Magic(1234567890123456789), since: 1798035982000 }];
    assert_eq!(protocol::line(&ToTerminal::track(&tracks)).trim_end(), examples.lines().nth(3).unwrap());
}
