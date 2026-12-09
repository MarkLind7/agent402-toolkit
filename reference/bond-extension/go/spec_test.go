package agent402bond

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func strs(v any) []string {
	out := []string{}
	for _, x := range list(v) {
		out = append(out, x.(string))
	}
	return out
}

func loadSpecVectors(t *testing.T) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "test-vectors-spec.json"))
	if err != nil {
		t.Fatal(err)
	}
	v, err := DecodeJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	return v.(map[string]any)
}

func TestSpecParseVectors(t *testing.T) {
	v := loadSpecVectors(t)
	for _, x := range list(v["parse"]) {
		tc := x.(map[string]any)
		got := canon(t, SpecParsedJSON(ParseBondInfo(tc["extensions"])))
		if want := canon(t, tc["expect"]); !reflect.DeepEqual(got, want) {
			t.Errorf("%v: got %v want %v", tc["name"], got, want)
		}
	}
}

func TestSpecVerifyVectors(t *testing.T) {
	v := loadSpecVectors(t)
	deps := v["deps"].(map[string]any)
	policy := SpecPolicy{SupportedNetworks: strs(deps["supportedNetworks"]), TrustedPrograms: strs(deps["trustedPrograms"]), USDCMint: deps["usdcMint"].(string)}
	for _, x := range list(v["verify"]) {
		tc := x.(map[string]any)
		info := map[string]string{}
		for k, s := range tc["info"].(map[string]any) {
			info[k] = s.(string)
		}
		calls := 0
		got := VerifyBondInfo(info, policy, func(body map[string]any) (any, error) {
			calls++
			if body["method"] != "getAccountInfo" || !reflect.DeepEqual(canon(t, body["params"]), []any{info["bondAccount"], map[string]any{"encoding": "jsonParsed", "commitment": "confirmed"}}) {
				t.Errorf("%v: body %v", tc["name"], body)
			}
			if e, ok := tc["rpcError"].(string); ok {
				return nil, errors.New(e)
			}
			return tc["rpc"], nil
		})
		if want := canon(t, tc["expect"]); !reflect.DeepEqual(canon(t, got), want) {
			t.Errorf("%v: got %v want %v", tc["name"], canon(t, got), want)
		}
		if wantCalls := map[bool]int{true: 1, false: 0}[tc["read"] == true]; calls != wantCalls {
			t.Errorf("%v: %d RPC calls, want %d", tc["name"], calls, wantCalls)
		}
	}
}

func TestSpecEip155Vectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "test-vectors-spec-eip155.json"))
	if err != nil {
		t.Fatal(err)
	}
	dv, err := DecodeJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	v := dv.(map[string]any)
	deps := v["deps"].(map[string]any)
	evmUSDC := map[string]string{}
	for k, s := range deps["evmUsdc"].(map[string]any) {
		evmUSDC[k] = s.(string)
	}
	for _, x := range list(v["verify"]) {
		tc := x.(map[string]any)
		info := map[string]string{}
		for k, s := range tc["info"].(map[string]any) {
			info[k] = s.(string)
		}
		answers := list(tc["rpc"])
		calls := 0
		policy := SpecPolicy{SupportedNetworks: strs(deps["supportedNetworks"]), TrustedPrograms: strs(deps["trustedPrograms"]), USDCMint: deps["usdcMint"].(string), EVMUSDC: evmUSDC,
			PostBatch: func(body []any) (any, error) {
				if calls >= len(answers) {
					t.Errorf("%v: more reads than answers", tc["name"])
					return nil, errors.New("no answer")
				}
				want := []string{"eth_chainId", "eth_getBlockByNumber"}
				if calls == 1 {
					want = []string{"eth_call", "eth_call"}
				}
				for i, b := range body {
					if b.(map[string]any)["method"] != want[i] {
						t.Errorf("%v: read %d method %v", tc["name"], calls+1, b.(map[string]any)["method"])
					}
				}
				a := answers[calls]
				calls++
				if a == "TRANSPORT" {
					return nil, errors.New("transport")
				}
				return a, nil
			}}
		got := VerifyBondInfo(info, policy, func(map[string]any) (any, error) { t.Errorf("%v: single post used", tc["name"]); return nil, errors.New("x") })
		if want := canon(t, tc["expect"]); !reflect.DeepEqual(canon(t, got), want) {
			t.Errorf("%v: got %v want %v", tc["name"], canon(t, got), want)
		}
		if calls != len(answers) {
			t.Errorf("%v: %d reads, want %d", tc["name"], calls, len(answers))
		}
	}
}
