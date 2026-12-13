package ingest

import (
	"testing"

	"github.com/dkmr27/Rradmon/internal/store"
)

// Destinations of the apps added in schema versions 11 and 13 are named as heard, and
// ones stored before are put right when the database is opened.
func TestMoreAppAnnounces(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir + "/t.db")
	if err != nil {
		t.Fatal(err)
	}
	in, err := New(st, radio, nil)
	if err != nil {
		t.Fatal(err)
	}
	type want struct{ app, name, info string }
	cases := map[string]want{}
	for i, c := range []struct {
		app  string
		data []byte
		want want
	}{
		{"lxst.telephony", nil, want{"lxst.telephony", "", "LXST telephony"}},
		{"call.audio", []byte("Alice"), want{"call.audio", "Alice", `MeshChat call · "Alice"`}},
		{"rnsh", nil, want{"rnsh", "", "rnsh"}},
		{"rnstransport.network", nil, want{"rnstransport.network", "", "Network identity"}},
		{"retibbs.bbs", []byte(`{"server_name": "Bench BBS"}`), want{"retibbs.bbs", "Bench BBS", `RetiBBS · "Bench BBS"`}},
		{"urns.probe", nil, want{"urns.probe", "", "Probe (urns)"}}, // schema version 13
	} {
		pkt, ident := signedAnnounce(t, c.app, c.data)
		must(t, in.Frame("A", "test", frame(i, pkt, -80), true))
		cases[string(ident)] = c.want
	}

	check := func(st *store.Store, when string) {
		t.Helper()
		for ident, w := range cases {
			var app, name, info string
			err := st.DB.QueryRow(`SELECT COALESCE(app_name, ''), COALESCE(display_name, ''), COALESCE(info, '')
				FROM destinations WHERE identity_hash = ?`, []byte(ident)).Scan(&app, &name, &info)
			if err != nil {
				t.Fatalf("%s %s: %v", when, w.app, err)
			}
			if app != w.app || name != w.name || info != w.info {
				t.Errorf("%s: app %q, name %q, info %q; want %+v", when, app, name, info, w)
			}
		}
	}
	check(st, "as heard")

	// What a database written before this change holds, at schema version 10
	_, err = st.DB.Exec(`UPDATE destinations SET app_name = NULL, display_name = NULL,
		info = 'Announce · some bytes of app data'`)
	must(t, err)
	downgrade(t, st, 10)
	st.Close()

	st, err = store.Open(dir + "/t.db")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	check(st, "after the upgrade")
}
