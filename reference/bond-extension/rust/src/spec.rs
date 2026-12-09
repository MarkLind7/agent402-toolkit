//! Spec form of the x402 `bond` extension (`extensions.bond.info`, draft specs/extensions/bond.md), buyer side.
//!
//! Read only: never signs or pays. The declaration is untrusted input; every field is checked against client policy or
//! read on chain. A verified bond can only remove an *extra* confirmation a buyer added for unbonded sellers, never a
//! check or limit applied to every payment. A balance read is not cover reserved for one payment. Results use the
//! spec's error codes and match `../test-vectors-spec.json`. Internal review only, not independently audited.

use serde_json::{json, Map, Value};

pub const SPEC_FIELDS: [&str; 6] = ["network", "bondProgram", "seller", "bondAccount", "asset", "maxCover"];
const TOKEN_PROGRAMS: [&str; 2] = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];
const MAX_SAFE_INTEGER: u64 = (1u64 << 53) - 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SpecParsed {
    Info(Map<String, Value>),
    Invalid(Vec<String>),
}

pub struct SpecPolicy<'a> {
    pub supported_networks: &'a [String],
    pub trusted_programs: &'a [String],
    pub usdc_mint: &'a str,
}

fn is_b58(s: &str) -> bool {
    (32..=44).contains(&s.len()) && s.chars().all(|c| c.is_ascii_alphanumeric() && !matches!(c, '0' | 'O' | 'I' | 'l'))
}

fn is_max_cover(s: &str) -> bool {
    !s.is_empty() && s.len() <= 20 && s.as_bytes()[0] != b'0' && s.bytes().all(|b| b.is_ascii_digit())
}

/// None when there is no `bond`; Some(Info) with the six fields or Some(Invalid(field names)) otherwise.
pub fn parse_bond_info(extensions: &Value) -> Option<SpecParsed> {
    let b = extensions.as_object()?.get("bond")?;
    let Some(b) = b.as_object() else { return Some(SpecParsed::Invalid(vec!["bond".into()])) };
    let Some(info) = b.get("info").and_then(Value::as_object) else { return Some(SpecParsed::Invalid(vec!["info".into()])) };
    let mut out = Map::new();
    let mut bad = Vec::new();
    for k in SPEC_FIELDS {
        match info.get(k).and_then(Value::as_str) {
            Some(s) if k != "maxCover" || is_max_cover(s) => {
                out.insert(k.to_string(), Value::String(s.to_string()));
            }
            _ => bad.push(k.to_string()),
        }
    }
    Some(if bad.is_empty() { SpecParsed::Info(out) } else { SpecParsed::Invalid(bad) })
}

/// Vector shape: {"info": {...}} / {"invalid": "bond_invalid", "fields": [...]} / null
pub fn spec_parsed_to_json(p: &Option<SpecParsed>) -> Value {
    match p {
        None => Value::Null,
        Some(SpecParsed::Info(i)) => json!({ "info": i }),
        Some(SpecParsed::Invalid(f)) => json!({"invalid": "bond_invalid", "fields": f}),
    }
}

fn result(codes: Vec<&str>, extra: Map<String, Value>) -> Value {
    let mut m = Map::new();
    m.insert("verified".into(), Value::Bool(codes.is_empty()));
    m.insert("code".into(), codes.first().map_or(Value::Null, |c| json!(c)));
    m.insert("codes".into(), json!(codes));
    // No binding profile here, so never "locked".
    m.insert("level".into(), if codes.is_empty() { json!("funding_visible") } else { Value::Null });
    m.insert("coverUsd".into(), Value::Null);
    m.extend(extra);
    m.insert("reservedForThisPayment".into(), Value::Bool(false));
    Value::Object(m)
}

/// Check a parsed info against the policy and, when that passes, read the bond account once with `post(body)`.
pub fn verify_bond_info<F>(info: &Map<String, Value>, policy: &SpecPolicy, post: F) -> Value
where
    F: FnOnce(&Value) -> Result<Value, String>,
{
    let f = |k: &str| info.get(k).and_then(Value::as_str).unwrap_or("");
    if !policy.supported_networks.iter().any(|n| n == f("network")) {
        return result(vec!["bond_network_unsupported"], Map::new());
    }
    // eip155:* takes two reads: use verify_eip155. Any family other than solana:* is unsupported here.
    if !f("network").starts_with("solana:") {
        return result(vec!["bond_network_unsupported"], Map::new());
    }
    if !policy.trusted_programs.iter().any(|p| p == f("bondProgram")) {
        return result(vec!["bond_program_untrusted"], Map::new());
    }
    if !["bondProgram", "seller", "bondAccount", "asset"].iter().all(|k| is_b58(f(k))) {
        return result(vec!["bond_invalid"], Map::new());
    }
    let max_cover: u128 = match f("maxCover").parse() {
        Ok(v) if is_max_cover(f("maxCover")) => v,
        _ => return result(vec!["bond_invalid"], Map::new()),
    };
    let body = json!({"jsonrpc": "2.0", "id": 1, "method": "getAccountInfo",
                      "params": [f("bondAccount"), {"encoding": "jsonParsed", "commitment": "confirmed"}]});
    let Ok(answer) = post(&body) else { return result(vec!["bond_read_failed"], Map::new()) };
    let Some(res) = answer.get("result").and_then(Value::as_object) else { return result(vec!["bond_read_failed"], Map::new()) };
    let mut at = Map::new();
    if let Some(slot) = res.get("context").and_then(|c| c.get("slot")).and_then(Value::as_u64) {
        if slot <= MAX_SAFE_INTEGER {
            at.insert("readAtSlot".into(), json!(slot));
            at.insert("readCommitment".into(), json!("confirmed"));
        }
    }
    let value = res.get("value").unwrap_or(&Value::Null);
    if value.is_null() || value.as_object().map_or(false, Map::is_empty) {
        return result(vec!["bond_account_missing"], at);
    }
    let mut codes: Vec<&str> = Vec::new();
    if !value.get("owner").and_then(Value::as_str).map_or(false, |o| TOKEN_PROGRAMS.contains(&o)) {
        codes.push("bond_not_token_account");
    }
    let p = value.get("data").and_then(|d| d.get("parsed")).and_then(|x| x.get("info")).and_then(Value::as_object).filter(|o| !o.is_empty());
    let Some(p) = p else {
        if codes.is_empty() {
            codes.push("bond_not_token_account");
        }
        return result(codes, at);
    };
    if p.get("mint").and_then(Value::as_str) != Some(f("asset")) {
        codes.push("bond_asset_mismatch");
    }
    if p.get("owner").and_then(Value::as_str) != Some(f("seller")) {
        codes.push("bond_owner_mismatch");
    }
    let state = p.get("state").and_then(Value::as_str).unwrap_or("");
    let delegate = p.get("delegate").and_then(Value::as_str).unwrap_or("");
    let close = p.get("closeAuthority").and_then(Value::as_str).unwrap_or("");
    if (!state.is_empty() && state != "initialized") || !delegate.is_empty() || (!close.is_empty() && close != f("seller")) {
        codes.push("bond_account_state");
    }
    let balance: Option<u128> = p
        .get("tokenAmount")
        .and_then(|t| t.get("amount"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse().ok());
    let Some(balance) = balance else {
        if !codes.contains(&"bond_not_token_account") {
            codes.push("bond_not_token_account");
        }
        return result(codes, at);
    };
    if balance < max_cover {
        codes.push("bond_below_max_cover");
    }
    let mut extra = Map::new();
    extra.insert("balance".into(), json!(balance.to_string()));
    if codes.is_empty() && f("asset") == policy.usdc_mint {
        extra.insert("coverUsd".into(), json!(max_cover as f64 / 1e6));
    }
    extra.extend(at);
    result(codes, extra)
}

// ---- eip155:* network rules (draft revision 3), no binding profile. Mirrors the Python, TypeScript and Go references
// and ../test-vectors-spec-eip155.json: two batch reads at the `safe` block (eth_chainId + eth_getBlockByNumber, then
// ERC-20 decimals() + balanceOf(bondAccount)); bondAccount must equal seller (case-insensitive, no EIP-55 check).
// A pass is funding_visible only: allowances granted from bondAccount cannot be listed from chain state.

fn is_evm_addr(s: &str) -> bool {
    s.len() == 42 && s.starts_with("0x") && s[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// Hex quantity ("0x0", no leading zeros, at most 16 digits) as u64.
fn quantity(v: &Value) -> Option<u64> {
    let s = v.as_str()?.strip_prefix("0x")?;
    if s.is_empty() || s.len() > 16 || (s.len() > 1 && s.starts_with('0')) || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u64::from_str_radix(s, 16).ok()
}

/// 32-byte word as u128; None when it is not a word or does not fit 128 bits.
fn word(v: &Value) -> Option<u128> {
    let s = v.as_str()?.strip_prefix("0x")?;
    if s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()) || s[..32].bytes().any(|b| b != b'0') {
        return None;
    }
    u128::from_str_radix(&s[32..], 16).ok()
}

fn batch_items(answer: &Value, n: usize) -> Option<Vec<&Map<String, Value>>> {
    let l = answer.as_array().filter(|l| l.len() == n)?;
    (1..=n as u64)
        .map(|i| l.iter().filter_map(Value::as_object).find(|m| m.get("id").and_then(Value::as_u64) == Some(i)))
        .collect()
}

fn reverted(item: &Map<String, Value>) -> bool {
    let Some(e) = item.get("error").and_then(Value::as_object) else { return false };
    e.get("code").and_then(Value::as_i64) == Some(3)
        || e.get("message").and_then(Value::as_str).map_or(false, |m| m.to_lowercase().contains("revert"))
}

/// eip155:* check. `evm_usdc` maps an `eip155:<id>` network to its USDC address (for coverUsd); `post` sends one
/// JSON-RPC batch and is called at most twice.
pub fn verify_eip155<F>(info: &Map<String, Value>, policy: &SpecPolicy, evm_usdc: &Map<String, Value>, mut post: F) -> Value
where
    F: FnMut(&Value) -> Result<Value, String>,
{
    let f = |k: &str| info.get(k).and_then(Value::as_str).unwrap_or("");
    let failed = || result(vec!["bond_read_failed"], Map::new());
    if !policy.supported_networks.iter().any(|n| n == f("network")) {
        return result(vec!["bond_network_unsupported"], Map::new());
    }
    let chain_id = match f("network").strip_prefix("eip155:") {
        Some(id) if !id.is_empty() && id.len() <= 19 && !id.starts_with('0') && id.bytes().all(|b| b.is_ascii_digit()) => id.parse::<u64>().ok(),
        _ => None,
    };
    let Some(chain_id) = chain_id else { return result(vec!["bond_network_unsupported"], Map::new()) };
    if !policy.trusted_programs.iter().any(|p| p.eq_ignore_ascii_case(f("bondProgram"))) {
        return result(vec!["bond_program_untrusted"], Map::new());
    }
    if !["bondProgram", "seller", "bondAccount", "asset"].iter().all(|k| is_evm_addr(f(k))) {
        return result(vec!["bond_invalid"], Map::new());
    }
    let max_cover: u128 = match f("maxCover").parse() {
        Ok(v) if is_max_cover(f("maxCover")) => v,
        _ => return result(vec!["bond_invalid"], Map::new()),
    };
    let first = json!([
        {"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []},
        {"jsonrpc": "2.0", "id": 2, "method": "eth_getBlockByNumber", "params": ["safe", false]}
    ]);
    let Ok(answer) = post(&first) else { return failed() };
    let Some(items) = batch_items(&answer, 2) else { return failed() };
    // A wrong-chain RPC endpoint cannot read the declared network: retryable with another endpoint, not a verdict.
    if items[0].get("result").and_then(quantity) != Some(chain_id) {
        return failed();
    }
    let num_val = items[1].get("result").and_then(|b| b.get("number")).cloned().unwrap_or(Value::Null);
    let Some(num) = quantity(&num_val).filter(|n| *n <= MAX_SAFE_INTEGER) else { return failed() };
    let mut at = Map::new();
    at.insert("readAtBlock".into(), json!(num));
    at.insert("readFinality".into(), json!("safe"));
    let asset = f("asset").to_lowercase();
    let holder = f("bondAccount").to_lowercase();
    let second = json!([
        {"jsonrpc": "2.0", "id": 1, "method": "eth_call", "params": [{"to": asset, "data": "0x313ce567"}, num_val]},
        {"jsonrpc": "2.0", "id": 2, "method": "eth_call", "params": [{"to": asset, "data": format!("0x70a08231{}{}", "0".repeat(24), &holder[2..])}, num_val]}
    ]);
    let Ok(answer) = post(&second) else { return failed() };
    let Some(items) = batch_items(&answer, 2) else { return failed() };
    // A non-revert error (rate limit, node fault) is a failed read; a revert or a non-word answer means asset is not ERC-20.
    if items.iter().any(|it| it.contains_key("error") && !reverted(it)) {
        return failed();
    }
    let decimals = items[0].get("result").and_then(word).filter(|d| *d <= 255);
    let balance = items[1].get("result").and_then(word);
    let owner_ok = holder == f("seller").to_lowercase();
    let mut codes: Vec<&str> = Vec::new();
    let (Some(decimals), Some(balance)) = (decimals, balance) else {
        codes.push("bond_not_token_account");
        if !owner_ok {
            codes.push("bond_owner_mismatch");
        }
        return result(codes, at);
    };
    if !owner_ok {
        codes.push("bond_owner_mismatch");
    }
    if balance < max_cover {
        codes.push("bond_below_max_cover");
    }
    let mut extra = Map::new();
    extra.insert("balance".into(), json!(balance.to_string()));
    let usdc = evm_usdc.get(f("network")).and_then(Value::as_str);
    if codes.is_empty() && usdc.map_or(false, |u| u.eq_ignore_ascii_case(&asset)) {
        extra.insert("coverUsd".into(), json!(max_cover as f64 / 10f64.powi(decimals as i32)));
    }
    extra.extend(at);
    result(codes, extra)
}
