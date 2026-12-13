package reticulum

import (
	"strings"
	"testing"
)

// Apps added after rrc.hub: each is labelled, and the ones whose app data
// carries a name give it.
func TestMoreAppNames(t *testing.T) {
	for _, c := range []struct {
		name, data, summary, display string
	}{
		{"lxst.telephony", "", "LXST telephony", ""},
		{"call.audio", "Alice", `MeshChat call · "Alice"`, "Alice"},
		{"rncp.receive", "", "rncp", ""},
		{"rnx.execute", "", "rnx", ""},
		{"rnsh", "", "rnsh", ""},
		{"rnstransport.network", "", "Network identity", ""},
		{"retibbs.bbs", `{"server_name": "Bench BBS"}`, `RetiBBS · "Bench BBS"`, "Bench BBS"},
		{"urns.probe", "", "Probe (urns)", ""},
	} {
		nh := NameHash(c.name)
		if got := WellKnownName(nh); got != c.name {
			t.Errorf("%s: well-known name %q", c.name, got)
		}
		info := DescribeAnnounce(nh, []byte(c.data))
		if info.Summary != c.summary || info.Name != c.display {
			t.Errorf("%s: summary %q, name %q", c.name, info.Summary, info.Name)
		}
		if n := DisplayName(nh, []byte(c.data)); n != c.display {
			t.Errorf("%s: display name %q", c.name, n)
		}
	}
}

// RetiBBS app data is untrusted JSON: anything else gives no name, and the
// name is cleaned like any other.
func TestRetiBBSName(t *testing.T) {
	nh := NameHash("retibbs.bbs")
	for _, bad := range []string{"", "not json", `{"server_name": 5}`, `["x"]`, `{"other": "x"}`} {
		if n := DisplayName(nh, []byte(bad)); n != "" {
			t.Errorf("%q: name %q", bad, n)
		}
	}
	if n := RetiBBSName([]byte(`{"server_name": "a\u001b‮b"}`)); n != "ab" {
		t.Errorf("control characters kept: %q", n)
	}
	if n := RetiBBSName([]byte(`{"server_name": "` + strings.Repeat("x", 400) + `"}`)); len([]rune(n)) > MaxTextRunes+1 {
		t.Errorf("name not capped: %d runes", len([]rune(n)))
	}
}
