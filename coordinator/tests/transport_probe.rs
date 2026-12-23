//! El EA se sustituye por un cliente TCP real que responde como TransportProbe.mq5.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::thread;
use std::time::Duration;

use coordinator::Result;
use coordinator::probe::{self, Report};

fn probe_against(messages: u32, terminal: fn(TcpStream)) -> Result<Report> {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let client = thread::spawn(move || terminal(TcpStream::connect(address).unwrap()));
    let (stream, _) = listener.accept().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let report = probe::run(stream, &dir.path().join("p.sqlite"), messages, Duration::from_millis(300));
    client.join().unwrap();
    report
}

fn answer(stream: TcpStream, reply: fn(&str) -> String) {
    let mut writer = stream.try_clone().unwrap();
    for line in BufReader::new(stream).lines() {
        let Ok(line) = line else { return };
        if writer.write_all(reply(&line).as_bytes()).is_err() {
            return;
        }
    }
}

#[test]
fn round_trip_includes_the_terminal_delay() {
    let report = probe_against(20, |s| {
        answer(s, |ping| {
            thread::sleep(Duration::from_millis(10));
            ping.replace("ping", "pong") + "\n"
        })
    })
    .unwrap();
    assert_eq!(report.messages, 20);
    assert!(report.round_trip.p50 >= Duration::from_millis(10));
    assert!(report.disk.p50 < report.round_trip.p50);
}

#[test]
fn accepts_windows_line_endings() {
    assert!(probe_against(3, |s| answer(s, |ping| ping.replace("ping", "pong") + "\r\n")).is_ok());
}

#[test]
fn a_reply_to_another_message_is_an_error() {
    let error = probe_against(3, |s| answer(s, |_| "pong 99\n".into())).unwrap_err();
    assert!(error.to_string().contains("respuesta inesperada"), "{error}");
}

#[test]
fn a_silent_terminal_times_out() {
    let error = probe_against(3, |s| {
        thread::sleep(Duration::from_millis(500));
        drop(s);
    })
    .unwrap_err();
    assert!(error.to_string().contains("sin respuesta"), "{error}");
}

#[test]
fn a_closed_connection_is_an_error() {
    let error = probe_against(3, |s| {
        BufReader::new(&s).read_line(&mut String::new()).unwrap();
    })
    .unwrap_err();
    assert!(error.to_string().contains("cerró la conexión"), "{error}");
}
