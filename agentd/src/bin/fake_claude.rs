//! Stand-in for `claude -p --input-format stream-json` in the integration
//! tests: acknowledges control requests (with the request as response), echoes user text as an assistant
//! reply and asks for a permission when the text says "write". "args" answers with its
//! own command line; "/clear" starts a new session like the real one; "limit" fails the turn
//! like a full account, "login" like a login that cannot be renewed; "fallback" is refused for
//! Opus but still answered (a model fallback), "fail" fails the turn for another reason;
//! "answered but failed" answers and then calls the finished turn an error. A profile whose
//! `.credentials.json` says "expired" when Claude starts fails every prompt the same way: like the
//! real one, it keeps the login it read at its start. `get_context_usage` answers with a token count, a control request of
//! subtype "refuse" with an error. "stream" starts a streamed reply and leaves it unfinished
//! ("Hallo ", the second part a moment later, so a test can detach in between); "finish" ends it
//! with "Welt", the complete message and the result. "burst" streams "Hal", "lo ", "Welt" at once
//! with a subagent's piece in between, then the message and the result. "idle" ends its turn
//! without a result: it only says so in its session file, like a result agentd missed. "busy" ends
//! its turn with a result and says in that file that it is in the next one, which it began itself. Called with `--no-session-persistence` it
//! is the title call and names a request containing "name me". After "background" it outlives a
//! closed stdin, like the real one while a background shell runs.

use std::fs;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

/// How long a Claude with a background shell outlives its closed stdin: past agentd's grace.
const BACKGROUND_LINGER: Duration = Duration::from_secs(30);
/// Between the two parts of "stream": long enough for a test to close its app in between.
const STREAM_PAUSE: Duration = Duration::from_millis(300);

fn stream_event(inner: Value) -> Value {
    json!({ "type": "stream_event", "uuid": "stream", "parent_tool_use_id": null, "event": inner })
}

fn text_delta(text: &str) -> Value {
    stream_event(json!({ "type": "content_block_delta", "index": 1, "delta": { "type": "text_delta", "text": text } }))
}

/// What the one-shot title call (`agentd::titles`) gets back. Only a request that asks for it is
/// named, so the other tests never write a title into the real home folder.
const TITLE_MARKER: &str = "name me";

/// The marker a test writes as `.credentials.json` for a login Claude can no longer renew.
const DEAD_LOGIN: &str = "expired";
const LOGIN_FAILURE: &str = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude /login`";

/// An ordinary answer that reads like a limit message, for "answered but failed".
const ANSWER_ABOUT_LIMITS: &str = "Bull shows \"You've hit your session limit\" when an account is full.";

fn profile_dir() -> PathBuf {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).expect("no home");
    std::env::var_os("CLAUDE_CONFIG_DIR").map_or_else(|| PathBuf::from(home).join(".claude"), PathBuf::from)
}

/// Read once at the start, as the real Claude reads its login once.
fn has_dead_login() -> bool {
    fs::read_to_string(profile_dir().join(".credentials.json")).is_ok_and(|text| text.trim() == DEAD_LOGIN)
}

/// Writes `<profile>/sessions/<pid>.json` the way Claude Code does when a turn ends or starts.
fn report_status(status: &str) {
    let sessions = profile_dir().join("sessions");
    fs::create_dir_all(&sessions).expect("sessions folder");
    let now = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock").as_millis();
    let pid = std::process::id();
    let file = json!({ "pid": pid, "sessionId": "fake", "status": status, "statusUpdatedAt": now });
    // Whole or not at all, like a reader expects it.
    let partial = sessions.join(format!("{pid}.json.tmp"));
    fs::write(&partial, file.to_string()).expect("session file");
    fs::rename(partial, sessions.join(format!("{pid}.json"))).expect("session file");
}

fn main() {
    // The title call: lean one-shot flags, the prompt as the last argument, nothing on stdin.
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|arg| arg == "--no-session-persistence") {
        let prompt = args.last().map(String::as_str).unwrap_or_default();
        if prompt.contains(TITLE_MARKER) {
            let previous = prompt.lines().next().unwrap_or_default().trim_start_matches("Previous title: ");
            println!("\"Titled after {previous}.\"");
        }
        return;
    }
    let is_login_dead = has_dead_login();
    let mut out = io::stdout().lock();
    let mut say = |value: Value| {
        writeln!(out, "{value}").and_then(|()| out.flush()).expect("stdout closed");
    };
    let mut has_background = false;
    for line in io::stdin().lock().lines().map_while(Result::ok) {
        let message: Value = serde_json::from_str(&line).expect("agentd sent invalid JSON");
        match message["type"].as_str() {
            // Like a plan without auto mode, which refuses to switch to it.
            Some("control_request") if message["request"]["mode"] == "refuse" => say(json!({ "type": "control_response",
                "response": { "subtype": "error", "request_id": message["request_id"], "error": "mode refused" } })),
            // Like Claude Code 2.1.348: the bridge reports its state around the answer.
            Some("control_request") if message["request"]["subtype"] == "remote_control" && message["request"]["enabled"] == true => {
                say(json!({ "type": "control_response", "response": { "subtype": "success", "request_id": message["request_id"],
                    "response": { "session_url": "https://claude.ai/code/session_fake" } } }));
                say(json!({ "type": "system", "subtype": "bridge_state", "state": "connected" }));
            }
            // `initialize` lists the commands and models, like the real one.
            Some("control_request") => say(match message["request"]["subtype"].as_str() {
                Some("initialize") => json!({ "type": "control_response", "response": { "subtype": "success",
                    "request_id": message["request_id"], "response": { "commands": [{ "name": "compact",
                        "description": "Free up context", "argumentHint": "<instructions>" }],
                        "models": [{ "value": "opus", "resolvedModel": "claude-opus-5-5", "displayName": "Opus 5.5" }] } } }),
                Some("get_context_usage") => json!({ "type": "control_response", "response": { "subtype": "success",
                    "request_id": message["request_id"], "response": { "totalTokens": 42 } } }),
                Some("refuse") => json!({ "type": "control_response", "response": { "subtype": "error",
                    "request_id": message["request_id"], "error": "refused on purpose" } }),
                _ => json!({ "type": "control_response",
                    "response": { "subtype": "success", "request_id": message["request_id"], "response": message["request"] } }),
            }),
            Some("control_response") => say(json!({ "type": "result", "subtype": "success",
                "result": format!("decision: {}", message["response"]["response"]["behavior"]) })),
            Some("user") => {
                let mut text = message["message"]["content"][0]["text"].as_str().unwrap_or_default().to_string();
                // Lets a test see the command line agentd started Claude with.
                if text == "args" {
                    text = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
                }
                // Lets a test see the uuid agentd stamped the message with.
                if text == "stamp" {
                    text = message["uuid"].as_str().unwrap_or("unstamped").to_string();
                }
                if text == "/clear" {
                    say(json!({ "type": "conversation_reset", "trigger": "clear" }));
                    say(json!({ "type": "system", "subtype": "init", "session_id": "cleared-session" }));
                    // A subagent's init must not move the tab to its session.
                    say(json!({ "type": "system", "subtype": "init", "session_id": "subagent-session",
                        "parent_tool_use_id": "toolu_1" }));
                    say(json!({ "type": "result", "subtype": "success", "result": "" }));
                    continue;
                }
                // A full account, as Claude Code reports it; the reset lies far ahead so no test resumes.
                // "limit twice": two prompts queued in Claude both fail on the full account.
                // A login Claude can no longer renew, as on 28.11.2026.
                if text == "login" || is_login_dead {
                    say(json!({ "type": "result", "subtype": "success", "is_error": true, "result": LOGIN_FAILURE }));
                    continue;
                }
                if text == "limit" || text == "limit twice" {
                    say(json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "rejected",
                        "resetsAt": 4_102_444_800_u64, "rateLimitType": "five_hour" } }));
                    let failures = if text == "limit" { 1 } else { 2 };
                    for _ in 0..failures {
                        say(json!({ "type": "result", "subtype": "success", "is_error": true,
                            "result": "You've hit your session limit · resets 3am" }));
                    }
                    continue;
                }
                if text == "fallback" {
                    say(json!({ "type": "rate_limit_event", "rate_limit_info": { "status": "rejected",
                        "resetsAt": 4_102_444_800_u64, "rateLimitType": "seven_day_opus" } }));
                    say(json!({ "type": "result", "subtype": "success", "result": "answered by the fallback model" }));
                    continue;
                }
                if text == "fail" {
                    say(json!({ "type": "result", "subtype": "error_during_execution", "is_error": true, "result": "API Error: 500" }));
                    continue;
                }
                if text == "answered but failed" {
                    say(json!({ "type": "assistant", "uuid": "answered",
                        "message": { "role": "assistant", "content": [{ "type": "text", "text": ANSWER_ABOUT_LIMITS }] } }));
                    say(json!({ "type": "result", "subtype": "success", "is_error": true, "result": ANSWER_ABOUT_LIMITS,
                        "permission_denials": [{ "tool_name": "Bash", "tool_input": { "command": "secret" } }] }));
                    continue;
                }
                if text == "stream" {
                    say(stream_event(json!({ "type": "message_start", "message": { "id": "msg_stream" } })));
                    say(stream_event(json!({ "type": "content_block_start", "index": 0, "content_block": { "type": "thinking" } })));
                    say(stream_event(json!({ "type": "content_block_delta", "index": 0,
                        "delta": { "type": "thinking_delta", "thinking": "Erst lesen." } })));
                    say(json!({ "type": "assistant", "uuid": "stream-thinking",
                        "message": { "role": "assistant", "content": [{ "type": "thinking", "thinking": "Erst lesen." }] } }));
                    say(text_delta("Hal"));
                    thread::sleep(STREAM_PAUSE);
                    say(text_delta("lo "));
                    continue;
                }
                if text == "burst" {
                    say(stream_event(json!({ "type": "message_start", "message": { "id": "msg_burst" } })));
                    say(text_delta("Hal"));
                    say(text_delta("lo "));
                    say(json!({ "type": "stream_event", "uuid": "sub", "parent_tool_use_id": "toolu_1",
                        "event": { "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": "intern" } } }));
                    say(text_delta("Welt"));
                    say(json!({ "type": "assistant", "uuid": "burst-text",
                        "message": { "role": "assistant", "content": [{ "type": "text", "text": "Hallo Welt" }] } }));
                    say(json!({ "type": "result", "subtype": "success", "result": "Hallo Welt" }));
                    continue;
                }
                if text == "finish" {
                    say(text_delta("Welt"));
                    say(json!({ "type": "assistant", "uuid": "stream-text",
                        "message": { "role": "assistant", "content": [{ "type": "text", "text": "Hallo Welt" }] } }));
                    say(stream_event(json!({ "type": "message_delta", "usage": { "output_tokens": 5 } })));
                    say(json!({ "type": "result", "subtype": "success", "result": "Hallo Welt" }));
                    continue;
                }
                // A shell left running in the background, as Claude Code lists it after the start.
                if text == "background" {
                    has_background = true;
                    say(json!({ "type": "system", "subtype": "background_tasks_changed",
                        "tasks": [{ "task_id": "b1", "task_type": "local_bash" }] }));
                    say(json!({ "type": "result", "subtype": "success", "result": "started" }));
                    continue;
                }
                if text == "idle" {
                    report_status("idle");
                    continue;
                }
                // The turn agentd sent ends, and Claude is in one it started by itself.
                if text == "busy" {
                    report_status("busy");
                    say(json!({ "type": "result", "subtype": "success", "result": "done" }));
                    continue;
                }
                if text.contains("write") {
                    say(json!({ "type": "control_request", "request_id": "perm-1",
                        "request": { "subtype": "can_use_tool", "tool_name": "Write", "input": {} } }));
                    continue;
                }
                say(json!({ "type": "assistant", "uuid": "a1",
                    "message": { "role": "assistant", "content": [{ "type": "text", "text": format!("echo: {text}") }] } }));
                say(json!({ "type": "result", "subtype": "success", "result": format!("echo: {text}") }));
            }
            _ => {}
        }
    }
    if has_background {
        thread::sleep(BACKGROUND_LINGER);
    }
}
