package ingest

import (
	"encoding/hex"
	"errors"
	"testing"

	"github.com/dkmr27/Rradmon/internal/store"
)

func TestInspectPacket(t *testing.T) {
	in, st := setup(t)
	ann, _ := signedAnnounce(t, "nomadnetwork.node", []byte("Garden Node"))
	must(t, in.Frame("A", "test", frame(0, ann, -90), true))
	must(t, in.Frame("A", "test", frame(100, pkt(1), -90), true))

	id := func(pktType int) (id int64) {
		must(t, st.DB.QueryRow(`SELECT id FROM packets WHERE pkt_type = ?`, pktType).Scan(&id))
		return id
	}
	d, err := st.InspectPacket(id(1))
	must(t, err)
	if !d.Stored || d.Hex != hex.EncodeToString(ann[1:]) { // without the RNode header byte
		t.Errorf("announce: %+v", d)
	}
	label := ""
	for _, f := range d.Fields {
		if f.Name == "Destination" {
			label = f.Label
		}
	}
	if label != "Garden Node · nomadnetwork.node" {
		t.Errorf("destination label %q", label)
	}

	// Stripping keeps announces only; a stripped packet says so
	if _, err := st.StripPayloads(); err != nil {
		t.Fatal(err)
	}
	if d, err = st.InspectPacket(id(0)); err != nil || d.Stored || d.Hex != "" || d.Fields != nil {
		t.Errorf("stripped: %+v %v", d, err)
	}
	if d, err = st.InspectPacket(id(1)); err != nil || !d.Stored {
		t.Errorf("announce after stripping: %+v %v", d, err)
	}
	if _, err = st.InspectPacket(999); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("no such packet: %v", err)
	}
}
