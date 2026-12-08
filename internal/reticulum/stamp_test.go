package reticulum

import (
	"bufio"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"
)

// The table is RNS's, unchanged: RNS asserts this digest of it.
func TestStampTableDigest(t *testing.T) {
	parts := make([]string, len(stampTab))
	for i, v := range stampTab {
		parts[i] = strconv.FormatUint(v, 10)
	}
	h := sha256.Sum256([]byte(strings.Join(parts, ",")))
	if got := hex.EncodeToString(h[:]); got != "55ba3ce1df224895b0dfdc102eb4359fc2f5a7efefee68df0cc90c8a8ac24f48" {
		t.Fatalf("stamp table digest %s", got)
	}
	if stampTab[0] != 1<<33 {
		t.Fatal("TAB[0] is not 2^33")
	}
}

// testdata/stampvec.txt: workblock, stamp and value, from a Python
// transcription of RNS 1.6.2 Stamps.stamp_value over RNS's table.
func TestStampValueVectors(t *testing.T) {
	f, err := os.Open("testdata/stampvec.txt")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	n := 0
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		var wbHex, stHex string
		var want float64
		if _, err := fmt.Sscan(sc.Text(), &wbHex, &stHex, &want); err != nil {
			t.Fatal(err)
		}
		wb, _ := hex.DecodeString(wbHex)
		st, _ := hex.DecodeString(stHex)
		if got := StampValue(wb, st); got != want {
			t.Errorf("stamp %s: value %v, want %v", stHex, got, want)
		}
		n++
	}
	if n < 40 {
		t.Fatalf("only %d vectors", n)
	}
}

// mineStampExt makes an 18-byte stamp extension of at least minValue for the
// announce material, asking lrCost for links. For tests.
func mineStampExt(t testing.TB, dest, pub, nameHash []byte, minValue, lrCost float64) []byte {
	t.Helper()
	material := append(append(append([]byte{}, dest...), pub...), nameHash...)
	st := make([]byte, stampLen)
	for i := uint64(0); ; i++ {
		binary.BigEndian.PutUint64(st[6:], i)
		if StampValue(material, st) >= minValue {
			break
		}
	}
	fp := int(lrCost*256 + 0.5)
	ext := append([]byte{stampExtMarker, 0}, st...)
	return append(ext, byte(fp&0xFF), byte(fp>>8))
}

func TestSplitStamp(t *testing.T) {
	dest, pub, nh := make([]byte, 16), make([]byte, 64), NameHash("nomadnetwork.node")
	rand.Read(dest)
	rand.Read(pub)
	ext := mineStampExt(t, dest, pub, nh, MinStampValue, 12.5)
	name := []byte("Bench Node")

	body, st := SplitStamp(dest, pub, nh, append(append([]byte{}, name...), ext...))
	if st == nil || string(body) != "Bench Node" {
		t.Fatalf("body %q, stamp %+v", body, st)
	}
	if st.Value < MinStampValue || st.LRCost != 12.5 || st.Flags != 0 || len(st.Ext) != stampExtLen {
		t.Errorf("stamp %+v", st)
	}
	if DisplayName(nh, body) != "Bench Node" {
		t.Error("name not read after the stamp is taken off")
	}

	// A stamp alone: no app data left
	if body, st := SplitStamp(dest, pub, nh, ext); st == nil || body != nil {
		t.Errorf("stamp only: body %q, stamp %v", body, st)
	}

	// Not a stamp: each is left as it is
	bad := func(what string, data []byte) {
		t.Helper()
		if body, st := SplitStamp(dest, pub, nh, data); st != nil || string(body) != string(data) {
			t.Errorf("%s: taken as a stamp", what)
		}
	}
	mod := func(i int, b byte) []byte {
		e := append(append([]byte{}, name...), ext...)
		e[len(name)+i] = b
		return e
	}
	bad("short", ext[1:])
	bad("wrong marker", mod(0, 0xC0))
	bad("reserved bit set", mod(17, ext[17]|0x80))
	bad("cost over 100", mod(17, 101))
	bad("other material", func() []byte {
		d := append([]byte{}, name...)
		return append(d, mineStampExt(t, pub[:16], pub, nh, MinStampValue, 0)...)
	}())
	bad("plain text", []byte("an ordinary NomadNet node name"))

	// The same stamp on another destination is (almost surely) not a stamp there
	other := append([]byte{}, dest...)
	other[0] ^= 1
	if _, st := SplitStamp(other, pub, nh, ext); st != nil {
		t.Errorf("stamp kept its value on other material: %v", st.Value)
	}
}

// Random app data never panics, and is only rarely taken for a stamp.
func TestSplitStampRandom(t *testing.T) {
	dest, pub, nh := make([]byte, 16), make([]byte, 64), make([]byte, 10)
	hits := 0
	for i := 0; i < 20000; i++ {
		b := make([]byte, i%40)
		rand.Read(b)
		if len(b) >= stampExtLen && i%3 == 0 {
			b[len(b)-stampExtLen] = stampExtMarker
			b[len(b)-1] &= 0x3F
		}
		if _, st := SplitStamp(dest, pub, nh, b); st != nil {
			hits++
		}
	}
	if hits > 2 { // about 3,600 tails look like stamps; each passes 1 time in 2^15
		t.Errorf("%d random tails taken as stamps", hits)
	}
}
