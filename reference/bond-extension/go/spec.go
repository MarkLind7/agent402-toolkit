package agent402bond

// Spec form of the x402 `bond` extension (`extensions.bond.info`, draft specs/extensions/bond.md), buyer side.
// Read only; results use the spec's error codes and match ../test-vectors-spec.json. A balance read is not cover
// reserved for one payment. Internal review only, not independently audited.

import (
	"encoding/json"
	"fmt"
	"math/big"
	"regexp"
	"strings"
)

// SpecFields are the `info` fields, in the order invalid fields are reported.
var SpecFields = []string{"network", "bondProgram", "seller", "bondAccount", "asset", "maxCover"}

var maxCoverPattern = regexp.MustCompile(`^[1-9][0-9]{0,19}$`)

// SpecParsed is either Info (all six fields) or Invalid ("bond_invalid") with the failing field names.
type SpecParsed struct {
	Info    map[string]string
	Invalid string
	Fields  []string
}

// ParseBondInfo returns nil when there is no `bond` in extensions.
func ParseBondInfo(extensions any) *SpecParsed {
	ext, ok := extensions.(map[string]any)
	if !ok {
		return nil
	}
	raw, ok := ext["bond"]
	if !ok {
		return nil
	}
	b, ok := raw.(map[string]any)
	if !ok {
		return &SpecParsed{Invalid: "bond_invalid", Fields: []string{"bond"}}
	}
	info, ok := b["info"].(map[string]any)
	if !ok {
		return &SpecParsed{Invalid: "bond_invalid", Fields: []string{"info"}}
	}
	out := map[string]string{}
	bad := []string{}
	for _, k := range SpecFields {
		s, ok := info[k].(string)
		if !ok || (k == "maxCover" && !maxCoverPattern.MatchString(s)) {
			bad = append(bad, k)
			continue
		}
		out[k] = s
	}
	if len(bad) > 0 {
		return &SpecParsed{Invalid: "bond_invalid", Fields: bad}
	}
	return &SpecParsed{Info: out}
}

// SpecParsedJSON gives the vector shape: {"info": {...}} / {"invalid": "bond_invalid", "fields": [...]} / nil.
func SpecParsedJSON(p *SpecParsed) any {
	switch {
	case p == nil:
		return nil
	case p.Info != nil:
		return map[string]any{"info": p.Info}
	default:
		return map[string]any{"invalid": p.Invalid, "fields": p.Fields}
	}
}

// SpecPolicy is the client's own policy: which networks it can read and which bond programs it trusts.
type SpecPolicy struct {
	SupportedNetworks []string
	TrustedPrograms   []string
	USDCMint          string
	// EVMUSDC maps an `eip155:<id>` network to its USDC address (for coverUsd). eip155:* only.
	EVMUSDC map[string]string
	// PostBatch sends one JSON-RPC batch (eip155:* reads). Nil means the client cannot read EVM networks.
	PostBatch func(body []any) (any, error)
}

func contains(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}

func specResult(codes []string, extra map[string]any) map[string]any {
	m := map[string]any{"verified": len(codes) == 0, "codes": codes, "coverUsd": nil, "reservedForThisPayment": false}
	if len(codes) > 0 {
		m["code"] = codes[0]
		m["level"] = nil
	} else {
		m["code"] = nil
		m["level"] = "funding_visible" // no binding profile here, so never "locked"
	}
	for k, v := range extra {
		m[k] = v
	}
	return m
}

// VerifyBondInfo checks a parsed info against the policy and, when that passes, reads the bond account once.
func VerifyBondInfo(info map[string]string, policy SpecPolicy, post PostFunc) map[string]any {
	if !contains(policy.SupportedNetworks, info["network"]) {
		return specResult([]string{"bond_network_unsupported"}, nil)
	}
	if strings.HasPrefix(info["network"], "eip155:") {
		return VerifyEip155(info, policy)
	}
	if !strings.HasPrefix(info["network"], "solana:") {
		return specResult([]string{"bond_network_unsupported"}, nil)
	}
	if !contains(policy.TrustedPrograms, info["bondProgram"]) {
		return specResult([]string{"bond_program_untrusted"}, nil)
	}
	for _, k := range []string{"bondProgram", "seller", "bondAccount", "asset"} {
		if !isB58(info[k]) {
			return specResult([]string{"bond_invalid"}, nil)
		}
	}
	body := map[string]any{"jsonrpc": "2.0", "id": 1, "method": "getAccountInfo",
		"params": []any{info["bondAccount"], map[string]any{"encoding": "jsonParsed", "commitment": BondReadCommitment}}}
	answer, err := post(body)
	if err != nil {
		return specResult([]string{"bond_read_failed"}, nil)
	}
	result, ok := obj(answer, "result").(map[string]any)
	if !ok {
		return specResult([]string{"bond_read_failed"}, nil)
	}
	at := map[string]any{}
	if n, ok := obj(obj(result, "context"), "slot").(json.Number); ok && isDigits(n.String()) {
		if v, ok := new(big.Int).SetString(n.String(), 10); ok && v.IsUint64() && v.Uint64() <= maxSafeInteger {
			at["readAtSlot"] = json.Number(n.String())
			at["readCommitment"] = BondReadCommitment
		}
	}
	value := result["value"]
	if m, isMap := value.(map[string]any); value == nil || (isMap && len(m) == 0) {
		return specResult([]string{"bond_account_missing"}, at)
	}
	codes := []string{}
	if owner, _ := obj(value, "owner").(string); !tokenPrograms[owner] {
		codes = append(codes, "bond_not_token_account")
	}
	p, _ := obj(obj(obj(value, "data"), "parsed"), "info").(map[string]any)
	if len(p) == 0 {
		if len(codes) == 0 {
			codes = append(codes, "bond_not_token_account")
		}
		return specResult(codes, at)
	}
	if s, ok := p["mint"].(string); !ok || s != info["asset"] {
		codes = append(codes, "bond_asset_mismatch")
	}
	if s, ok := p["owner"].(string); !ok || s != info["seller"] {
		codes = append(codes, "bond_owner_mismatch")
	}
	state, _ := p["state"].(string)
	delegate, _ := p["delegate"].(string)
	closeAuth, _ := p["closeAuthority"].(string)
	if (state != "" && state != "initialized") || delegate != "" || (closeAuth != "" && closeAuth != info["seller"]) {
		codes = append(codes, "bond_account_state")
	}
	var balance *big.Int
	if s, ok := obj(p["tokenAmount"], "amount").(string); ok && isDigits(s) {
		if v, ok := new(big.Int).SetString(s, 10); ok && v.BitLen() <= 128 {
			balance = v
		}
	}
	if balance == nil {
		if !contains(codes, "bond_not_token_account") {
			codes = append(codes, "bond_not_token_account")
		}
		return specResult(codes, at)
	}
	maxCover, _ := new(big.Int).SetString(info["maxCover"], 10)
	if balance.Cmp(maxCover) < 0 {
		codes = append(codes, "bond_below_max_cover")
	}
	extra := map[string]any{"balance": balance.String()}
	for k, v := range at {
		extra[k] = v
	}
	if len(codes) == 0 && info["asset"] == policy.USDCMint {
		f, _ := new(big.Float).SetInt(maxCover).Float64()
		extra["coverUsd"] = f / 1e6
	}
	return specResult(codes, extra)
}

// ---- eip155:* network rules (draft revision 3), no binding profile. Mirrors the Python and TypeScript references and
// ../test-vectors-spec-eip155.json: two batch reads at the `safe` block (eth_chainId + eth_getBlockByNumber, then
// ERC-20 decimals() + balanceOf(bondAccount)); bondAccount must equal seller (case-insensitive, no EIP-55 check).
// A pass is funding_visible only: allowances granted from bondAccount cannot be listed from chain state.

var (
	evmAddr     = regexp.MustCompile(`^0x[0-9a-fA-F]{40}$`)
	eip155Net   = regexp.MustCompile(`^eip155:([1-9][0-9]{0,18})$`)
	evmWord     = regexp.MustCompile(`^0x[0-9a-fA-F]{64}$`)
	evmQuantity = regexp.MustCompile(`^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$`)
	two128      = new(big.Int).Lsh(big.NewInt(1), 128)
)

func batchItems(answer any, n int) []map[string]any {
	l, ok := answer.([]any)
	if !ok || len(l) != n {
		return nil
	}
	out := make([]map[string]any, n)
	for _, a := range l {
		m, ok := a.(map[string]any)
		if !ok {
			continue
		}
		for i := 0; i < n; i++ {
			if fmt.Sprint(m["id"]) == fmt.Sprint(i+1) {
				out[i] = m
			}
		}
	}
	for _, m := range out {
		if m == nil {
			return nil
		}
	}
	return out
}

func reverted(item map[string]any) bool {
	e, ok := item["error"].(map[string]any)
	if !ok {
		return false
	}
	msg, _ := e["message"].(string)
	return fmt.Sprint(e["code"]) == "3" || strings.Contains(strings.ToLower(msg), "revert")
}

func hexInt(s any, pattern *regexp.Regexp) *big.Int {
	str, ok := s.(string)
	if !ok || !pattern.MatchString(str) {
		return nil
	}
	v, ok := new(big.Int).SetString(str[2:], 16)
	if !ok {
		return nil
	}
	return v
}

// VerifyEip155 applies the eip155:* rules; VerifyBondInfo calls it for eip155 networks.
func VerifyEip155(info map[string]string, policy SpecPolicy) map[string]any {
	m := eip155Net.FindStringSubmatch(info["network"])
	if m == nil || policy.PostBatch == nil {
		return specResult([]string{"bond_network_unsupported"}, nil)
	}
	chainID, _ := new(big.Int).SetString(m[1], 10)
	trusted := false
	for _, p := range policy.TrustedPrograms {
		if strings.EqualFold(p, info["bondProgram"]) {
			trusted = true
		}
	}
	if !trusted {
		return specResult([]string{"bond_program_untrusted"}, nil)
	}
	for _, k := range []string{"bondProgram", "seller", "bondAccount", "asset"} {
		if !evmAddr.MatchString(info[k]) {
			return specResult([]string{"bond_invalid"}, nil)
		}
	}
	failed := func() map[string]any { return specResult([]string{"bond_read_failed"}, nil) }
	first, err := policy.PostBatch([]any{
		map[string]any{"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []any{}},
		map[string]any{"jsonrpc": "2.0", "id": 2, "method": "eth_getBlockByNumber", "params": []any{"safe", false}},
	})
	if err != nil {
		return failed()
	}
	f := batchItems(first, 2)
	if f == nil {
		return failed()
	}
	// A wrong-chain RPC endpoint cannot read the declared network: retryable with another endpoint, not a verdict.
	if cid := hexInt(f[0]["result"], evmQuantity); cid == nil || cid.Cmp(chainID) != 0 {
		return failed()
	}
	numStr, _ := obj(f[1]["result"], "number").(string)
	num := hexInt(numStr, evmQuantity)
	if num == nil || !num.IsUint64() || num.Uint64() > maxSafeInteger {
		return failed()
	}
	at := map[string]any{"readAtBlock": json.Number(num.String()), "readFinality": "safe"}
	asset := strings.ToLower(info["asset"])
	holder := strings.ToLower(info["bondAccount"])
	second, err := policy.PostBatch([]any{
		map[string]any{"jsonrpc": "2.0", "id": 1, "method": "eth_call", "params": []any{map[string]any{"to": asset, "data": "0x313ce567"}, numStr}},
		map[string]any{"jsonrpc": "2.0", "id": 2, "method": "eth_call", "params": []any{map[string]any{"to": asset, "data": "0x70a08231" + strings.Repeat("0", 24) + holder[2:]}, numStr}},
	})
	if err != nil {
		return failed()
	}
	s := batchItems(second, 2)
	if s == nil {
		return failed()
	}
	// A non-revert error (rate limit, node fault) is a failed read; a revert or a non-word answer means asset is not ERC-20.
	for _, it := range s {
		if _, has := it["error"]; has && !reverted(it) {
			return failed()
		}
	}
	decimals := hexInt(s[0]["result"], evmWord)
	balance := hexInt(s[1]["result"], evmWord)
	ownerOK := holder == strings.ToLower(info["seller"])
	codes := []string{}
	if decimals == nil || decimals.Cmp(big.NewInt(255)) > 0 || balance == nil || balance.Cmp(two128) >= 0 {
		codes = append(codes, "bond_not_token_account")
		if !ownerOK {
			codes = append(codes, "bond_owner_mismatch")
		}
		return specResult(codes, at)
	}
	if !ownerOK {
		codes = append(codes, "bond_owner_mismatch")
	}
	maxCover, _ := new(big.Int).SetString(info["maxCover"], 10)
	if balance.Cmp(maxCover) < 0 {
		codes = append(codes, "bond_below_max_cover")
	}
	extra := map[string]any{"balance": balance.String()}
	for k, v := range at {
		extra[k] = v
	}
	if usdc, ok := policy.EVMUSDC[info["network"]]; ok && len(codes) == 0 && strings.EqualFold(usdc, asset) {
		f, _ := new(big.Float).SetInt(maxCover).Float64()
		d := new(big.Float).SetInt(new(big.Int).Exp(big.NewInt(10), decimals, nil))
		dv, _ := d.Float64()
		extra["coverUsd"] = f / dv
	}
	return specResult(codes, extra)
}
