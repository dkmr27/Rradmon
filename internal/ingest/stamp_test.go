package ingest

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"testing"

	"github.com/dkmr27/Rradmon/internal/reticulum"
	"github.com/dkmr27/Rradmon/internal/store"
)

// stampedAnnounce is signedAnnounce with a network stamp (RNS 1.6+) on the
// end of its app data, asking lrCost for links. Returns the frame, the
// identity hash and the app data as sent.
func stampedAnnounce(t *testing.T, app string, appData []byte, lrCost float64) ([]byte, []byte, []byte) {
	t.Helper()
	edPub, edPriv, _ := ed25519.GenerateKey(rand.Reader)
	pub := append(make([]byte, 32), edPub...)
	rand.Read(pub[:32])
	ih := sha256.Sum256(pub)
	nameHash := reticulum.NameHash(app)
	dh := sha256.Sum256(append(append([]byte{}, nameHash...), ih[:16]...))
	dest := dh[:16]

	material := bytes.Join([][]byte{dest, pub, nameHash}, nil)
	st := make([]byte, 14)
	for i := uint64(0); reticulum.StampValue(material, st) < reticulum.MinStampValue; i++ {
		binary.BigEndian.PutUint64(st[6:], i)
	}
	fp := int(lrCost*256 + 0.5)
	ext := append(append([]byte{0xC1, 0x00}, st...), byte(fp&0xFF), byte(fp>>8))
	sent := append(append([]byte{}, appData...), ext...)

	random := make([]byte, 10)
	rand.Read(random)
	sig := ed25519.Sign(edPriv, bytes.Join([][]byte{dest, pub, nameHash, random, sent}, nil))
	pkt := append([]byte{byte(reticulum.TypeAnnounce), 0}, dest...)
	pkt = append(pkt, 0)
	pkt = append(pkt, bytes.Join([][]byte{pub, nameHash, random, sig, sent}, nil)...)
	return append([]byte{0x20}, pkt...), ih[:16], sent
}

// downgrade winds a test database back to schema version v, undoing the
// schema changes of later migrations so they can run again on reopening.
func downgrade(t *testing.T, st *store.Store, v int) {
	t.Helper()
	var qs []string
	if v < 12 {
		qs = append(qs, `ALTER TABLE announces DROP COLUMN stamp`,
			`ALTER TABLE announces DROP COLUMN stamp_value`,
			`ALTER TABLE announces DROP COLUMN lr_cost`)
	}
	qs = append(qs, fmt.Sprintf(`PRAGMA user_version = %d`, v))
	for _, q := range qs {
		_, err := st.DB.Exec(q)
		must(t, err)
	}
}

// Stamped announces read like unstamped ones, and their stamp is kept apart;
// stamped announces stored before (schema version 11, stamp in app_data) are
// split when the database is opened.
func TestStampedAnnounces(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir + "/t.db")
	if err != nil {
		t.Fatal(err)
	}
	in, err := New(st, radio, nil)
	if err != nil {
		t.Fatal(err)
	}
	type want struct {
		name, info string
		appData    []byte
		lrCost     float64
		sent       []byte
	}
	cases := map[string]*want{}
	for i, c := range []struct {
		app    string
		data   []byte
		lrCost float64
		want   want
	}{
		{"nomadnetwork.node", []byte("Bench Node"), 0, want{"Bench Node", `NomadNet · "Bench Node"`, []byte("Bench Node"), 0, nil}},
		{"rnstransport.probe", nil, 12.5, want{"", "Probe", nil, 12.5, nil}},
		{"retibbs.bbs", []byte(`{"server_name": "BBS"}`), 0, want{"BBS", `RetiBBS · "BBS"`, []byte(`{"server_name": "BBS"}`), 0, nil}},
	} {
		pkt, ident, sent := stampedAnnounce(t, c.app, c.data, c.lrCost)
		must(t, in.Frame("A", "test", frame(i*1000, pkt, -80), true))
		w := c.want
		w.sent = sent
		cases[string(ident)] = &w
	}

	check := func(st *store.Store, when string) {
		t.Helper()
		for ident, w := range cases {
			var name, info string
			var appData []byte
			var value, lrCost *float64
			var valid int
			err := st.DB.QueryRow(`SELECT COALESCE(d.display_name, ''), COALESCE(d.info, ''), a.app_data,
				a.stamp_value, a.lr_cost, a.sig_valid FROM destinations d JOIN announces a ON a.dest_hash = d.hash
				WHERE d.identity_hash = ?`, []byte(ident)).Scan(&name, &info, &appData, &value, &lrCost, &valid)
			if err != nil {
				t.Fatalf("%s %s: %v", when, w.info, err)
			}
			if name != w.name || info != w.info || !bytes.Equal(appData, w.appData) || valid != int(reticulum.Valid) {
				t.Errorf("%s: name %q, info %q, app data %q, sig %d; want %q, %q, %q", when, name, info, appData, valid, w.name, w.info, w.appData)
			}
			if value == nil || *value < reticulum.MinStampValue || lrCost == nil || *lrCost != w.lrCost {
				t.Errorf("%s %s: stamp value %v, link cost %v", when, w.info, value, lrCost)
			}
		}
	}
	check(st, "as heard")

	// What a database written before this change holds, at schema version 11:
	// the stamp still in app_data, no stamp columns, summaries made with it
	for ident, w := range cases {
		_, err := st.DB.Exec(`UPDATE announces SET app_data = ? WHERE identity_hash = ?`, w.sent, []byte(ident))
		must(t, err)
	}
	_, err = st.DB.Exec(`UPDATE destinations SET display_name = NULL, info = 'Announce · 28 bytes of app data'`)
	must(t, err)
	downgrade(t, st, 11)
	st.Close()

	st, err = store.Open(dir + "/t.db")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	check(st, "after the upgrade")
}
