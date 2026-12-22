//! The models Claude Code offers in a session, for the app's model picker. Taken from Claude's own
//! list, so a new release (Opus 5.6) shows up without a change to Bull.

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ClaudeModel {
    /// What `set_model` takes: an alias (`opus`) or a full name (`claude-opus-4-8`).
    pub value: String,
    /// The model the value stands for now: `opus` → `claude-opus-5-5`.
    pub resolved_model: String,
    /// "Opus 5.5", as Claude Code names it.
    pub display_name: String,
    /// Older versions Claude Code shows only under "more models".
    pub is_overflow: bool,
}

/// The models in Claude's answer to `initialize`; `None` for every other line and for a Claude
/// Code too old to list them.
pub fn models_in(event: &Value) -> Option<Vec<ClaudeModel>> {
    if event["type"] != "control_response" {
        return None;
    }
    let list = event["response"]["response"].get("models")?.as_array()?;
    Some(list.iter().filter_map(model_of).collect())
}

fn model_of(item: &Value) -> Option<ClaudeModel> {
    let value = item.get("value")?.as_str()?;
    // "Default" is Claude Code's pick for the account; Bull shows that as the account default.
    if value.is_empty() || value == "default" {
        return None;
    }
    let text = |key: &str| item.get(key).and_then(Value::as_str).unwrap_or(value).to_string();
    Some(ClaudeModel {
        value: value.to_string(),
        resolved_model: text("resolvedModel"),
        display_name: text("displayName"),
        is_overflow: item.get("overflow").and_then(Value::as_bool).unwrap_or(false),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_models_of_the_initialize_answer_without_the_account_default() {
        let answer = json!({ "type": "control_response", "response": { "subtype": "success", "request_id": "agentd-1",
            "response": { "commands": [], "models": [
                { "value": "default", "resolvedModel": "claude-opus-5-5", "displayName": "Default (recommended)" },
                { "value": "opus", "resolvedModel": "claude-opus-5-6", "displayName": "Opus 5.6" },
                { "value": "claude-opus-4-8", "resolvedModel": "claude-opus-4-8", "displayName": "Opus 4.8", "overflow": true },
                { "displayName": "no value" }
            ] } } });
        assert_eq!(models_in(&answer), Some(vec![
            ClaudeModel { value: "opus".into(), resolved_model: "claude-opus-5-6".into(), display_name: "Opus 5.6".into(), is_overflow: false },
            ClaudeModel { value: "claude-opus-4-8".into(), resolved_model: "claude-opus-4-8".into(), display_name: "Opus 4.8".into(), is_overflow: true },
        ]));
    }

    #[test]
    fn ignores_answers_without_a_list_and_other_lines() {
        let old = json!({ "type": "control_response", "response": { "response": { "commands": [] } } });
        assert_eq!(models_in(&old), None);
        let changed = json!({ "type": "system", "subtype": "commands_changed", "models": [{ "value": "opus" }] });
        assert_eq!(models_in(&changed), None);
    }
}
