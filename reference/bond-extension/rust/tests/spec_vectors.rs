use agent402_bond::spec::{parse_bond_info, spec_parsed_to_json, verify_bond_info, SpecPolicy};
use serde_json::{json, Value};

fn vectors() -> Value {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../test-vectors-spec.json");
    serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect()
}

// serde_json keeps 5 and 5.0 apart; compare as f64 the way JSON readers in other languages do
fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, x)| (k.clone(), norm(x))).collect()),
        x => x.clone(),
    }
}

#[test]
fn spec_parse_vectors() {
    let v = vectors();
    for t in v["parse"].as_array().unwrap() {
        assert_eq!(spec_parsed_to_json(&parse_bond_info(&t["extensions"])), t["expect"], "{}", t["name"]);
    }
}

#[test]
fn spec_verify_vectors() {
    let v = vectors();
    let (nets, progs) = (strings(&v["deps"]["supportedNetworks"]), strings(&v["deps"]["trustedPrograms"]));
    let policy = SpecPolicy { supported_networks: &nets, trusted_programs: &progs, usdc_mint: v["deps"]["usdcMint"].as_str().unwrap() };
    for t in v["verify"].as_array().unwrap() {
        let info = t["info"].as_object().unwrap().clone();
        let mut calls = 0;
        let got = verify_bond_info(&info, &policy, |b| {
            calls += 1;
            assert_eq!(b["method"], "getAccountInfo");
            assert_eq!(b["params"], json!([info["bondAccount"], {"encoding": "jsonParsed", "commitment": "confirmed"}]));
            match t.get("rpcError").and_then(Value::as_str) {
                Some(e) => Err(e.to_string()),
                None => Ok(t["rpc"].clone()),
            }
        });
        assert_eq!(norm(&got), norm(&t["expect"]), "{}", t["name"]);
        assert_eq!(calls, if t["read"] == json!(true) { 1 } else { 0 }, "{}", t["name"]);
    }
}

#[test]
fn spec_eip155_vectors() {
    let p = concat!(env!("CARGO_MANIFEST_DIR"), "/../test-vectors-spec-eip155.json");
    let v: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
    let (nets, progs) = (strings(&v["deps"]["supportedNetworks"]), strings(&v["deps"]["trustedPrograms"]));
    let policy = SpecPolicy { supported_networks: &nets, trusted_programs: &progs, usdc_mint: v["deps"]["usdcMint"].as_str().unwrap() };
    let usdc = v["deps"]["evmUsdc"].as_object().unwrap().clone();
    for t in v["verify"].as_array().unwrap() {
        let info = t["info"].as_object().unwrap().clone();
        let answers = t["rpc"].as_array().unwrap().clone();
        let mut calls = 0usize;
        let got = agent402_bond::spec::verify_eip155(&info, &policy, &usdc, |b| {
            let want = if calls == 0 { ["eth_chainId", "eth_getBlockByNumber"] } else { ["eth_call", "eth_call"] };
            assert_eq!(b[0]["method"], want[0], "{}", t["name"]);
            assert_eq!(b[1]["method"], want[1], "{}", t["name"]);
            let a = answers.get(calls).cloned().expect("more reads than answers");
            calls += 1;
            if a == json!("TRANSPORT") { Err("transport".into()) } else { Ok(a) }
        });
        assert_eq!(norm(&got), norm(&t["expect"]), "{}", t["name"]);
        assert_eq!(calls, answers.len(), "{}", t["name"]);
        // the single-read entry point never reads an eip155 network
        let single = verify_bond_info(&info, &policy, |_| panic!("no read"));
        if t["expect"]["code"] != json!("bond_network_unsupported") && nets.iter().any(|n| n == info["network"].as_str().unwrap()) {
            assert_eq!(single["code"], json!("bond_network_unsupported"), "{}", t["name"]);
        }
    }
}
