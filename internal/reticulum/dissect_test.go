package reticulum

import (
	"bytes"
	"math/rand"
	"strings"
	"testing"
)

// names dissects a packet, checks that the fields cover it without gaps, and
// returns the payload's field names and all the fields.
func names(t *testing.T, raw []byte) (string, map[string]Field) {
	t.Helper()
	p, err := Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	at, byName := 0, map[string]Field{}
	var out []string
	for _, f := range Dissect(p) {
		if f.Offset != at || f.Len <= 0 {
			t.Fatalf("%x: %q at %d len %d, want it at %d", raw, f.Name, f.Offset, f.Len, at)
		}
		at += f.Len
		byName[f.Name] = f
		if f.Payload {
			out = append(out, f.Name)
		}
	}
	if at != len(raw) {
		t.Fatalf("%x: fields end at %d of %d", raw, at, len(raw))
	}
	return strings.Join(out, ", "), byName
}

func rawPacket(flags byte, dest []byte, context byte, dataLen int) []byte {
	b := append([]byte{flags, 3}, dest...)
	return append(append(b, context), make([]byte, dataLen)...)
}

func TestDissectLayouts(t *testing.T) {
	dest := bytes.Repeat([]byte{7}, HashLen)
	path := PlainDestHash("rnstransport.path.request")
	const link, plain = byte(DestLink) << 2, byte(DestPlain) << 2
	const lr, proof = byte(TypeLinkRequest), byte(TypeProof)
	for _, c := range []struct {
		what string
		raw  []byte
		want string
	}{
		{"message", rawPacket(0, dest, 0, 32+16+48+32), "One-time key, IV, Encrypted data, HMAC"},
		{"message, odd size", rawPacket(0, dest, 0, 32+16+47+32), "Data"},
		{"empty", rawPacket(0, dest, 0, 0), ""},
		{"link request data", rawPacket(link, dest, 0x09, 16+16+32), "IV, Encrypted data, HMAC"},
		{"keepalive", rawPacket(link, dest, 0xFA, 1), "Keepalive"},
		{"resource part", rawPacket(link, dest, 0x01, 400), "Resource part"},
		{"link request", rawPacket(lr, dest, 0, 64), "Encryption key, Signing key"},
		{"link request with settings", rawPacket(lr, dest, 0, 67), "Encryption key, Signing key, Link settings"},
		{"link proof", rawPacket(proof|link, dest, 0xFF, 99), "Signature, Encryption key, Link settings"},
		{"resource proof", rawPacket(proof|link, dest, 0x05, 64), "Resource hash, Proof"},
		{"implicit proof", rawPacket(proof, dest, 0, 64), "Signature"},
		{"explicit proof", rawPacket(proof, dest, 0, 96), "Packet hash, Signature"},
		{"path request", rawPacket(plain, path, 0, 48), "Path wanted to, Asked by, Tag"},
		{"path request, old", rawPacket(plain, path, 0, 32), "Path wanted to, Tag"},
		{"plain", rawPacket(plain, dest, 0, 9), "Data"},
	} {
		if got, _ := names(t, c.raw); got != c.want {
			t.Errorf("%s: %q, want %q", c.what, got, c.want)
		}
	}

	stamped := rawPacket(plain, path, 0, 64)
	stamped[2+HashLen+1+48] = stampExtMarker
	if got, _ := names(t, stamped); got != "Path wanted to, Asked by, Tag, Network stamp" {
		t.Errorf("stamped path request: %q", got)
	}

	// MTU 500, mode 1 (AES-256-CBC), as RNS Link.signalling_bytes packs them
	settings := rawPacket(lr, dest, 0, 67)
	copy(settings[len(settings)-3:], []byte{0x20, 0x01, 0xF4})
	if _, f := names(t, settings); f["Link settings"].Value != "MTU 500 bytes · AES-256-CBC" {
		t.Errorf("link settings: %q", f["Link settings"].Value)
	}
}

func TestDissectAnnounce(t *testing.T) {
	got, f := names(t, buildAnnounce(t, []byte("hello"), true))
	if want := "Encryption key, Signing key, Name hash, Random, Time made, Signature, App data"; got != want {
		t.Errorf("fields %q, want %q", got, want)
	}
	for name, want := range map[string]string{
		"Flags": "ANNOUNCE to a single destination", "Name hash": "rnstransport.probe",
		"Time made": "2026-11-12 11:00:00 UTC", "Signature": "valid",
	} {
		if f[name].Value != want {
			t.Errorf("%s: %q, want %q", name, f[name].Value, want)
		}
	}
	if !strings.Contains(f["App data"].Value, "As text: hello") {
		t.Errorf("app data: %q", f["App data"].Value)
	}
	if f["Transport ID"].Ref != "identity" || f["Destination"].Ref != "destination" {
		t.Errorf("refs: %+v", f)
	}
}

// Whatever is received, every byte is labelled once and nothing panics.
func TestDissectRandom(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	path := PlainDestHash("rnstransport.path.request")
	contexts := []byte{0, 1, 5, 8, 0xFA, 0xFF}
	for i := 0; i < 20000; i++ {
		raw := make([]byte, 2+2*HashLen+1+r.Intn(260))
		r.Read(raw)
		raw[0] &^= flagIFAC
		at := 2
		if raw[0]&flagHeader2 != 0 {
			at += HashLen
		}
		if i%4 == 0 {
			copy(raw[at:], path)
		}
		raw[at+HashLen] = contexts[r.Intn(len(contexts))]
		names(t, raw)
	}
}
