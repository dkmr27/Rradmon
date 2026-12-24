package ingest

import (
	"context"
	"encoding/hex"
	"testing"
	"time"
)

// Announces outlive receptions (60 and 14 days by default): a node whose
// announces have lost their receptions can still be opened.
func TestNodeAfterReceptionsExpire(t *testing.T) {
	in, st := setup(t)
	pkt, _ := signedAnnounce(t, "nomadnetwork.node", []byte("Garden Node"))
	must(t, in.Frame("A", "test", frame(0, pkt, -90), true))
	var ident []byte
	must(t, st.DB.QueryRow(`SELECT identity_hash FROM announces`).Scan(&ident))

	for _, c := range []struct{ days, copies int64 }{{1, 1}, {15, 0}} {
		now := t0.Add(time.Duration(c.days) * 24 * time.Hour)
		if _, err := st.Purge(context.Background(), now); err != nil {
			t.Fatal(err)
		}
		d, err := st.Node(hex.EncodeToString(ident), now)
		if err != nil {
			t.Fatalf("day %d: %v", c.days, err)
		}
		if len(d.Announces) != 1 || d.Announces[0].Copies != c.copies || d.Announces[0].MaxDelay != 0 {
			t.Errorf("day %d: announces %+v, want one with %d copies", c.days, d.Announces, c.copies)
		}
	}
}
