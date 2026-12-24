package reticulum

import (
	"bytes"
	"crypto/aes"
	"fmt"
	"strings"
)

// Field is one labelled run of bytes in a packet, for the packet inspector.
type Field struct {
	Name    string `json:"name"`
	Offset  int    `json:"offset"`
	Len     int    `json:"len"`
	Payload bool   `json:"payload,omitempty"` // after the Reticulum header
	Value   string `json:"value,omitempty"`   // what the bytes say
	Note    string `json:"note,omitempty"`    // what the field is
	Bits    []Bits `json:"bits,omitempty"`
	// Ref says what a 16-byte hash names, so that it can be looked up:
	// "identity" or "destination"
	Ref string `json:"ref,omitempty"`
	// Label is the name of what Ref points to, if known (set by the store)
	Label string `json:"label,omitempty"`
}

// Bits is a part of a field smaller than a byte.
type Bits struct {
	Name  string `json:"name"`
	Range string `json:"range"` // e.g. "2-3"; bit 0 is the lowest
	Bits  string `json:"bits"`
	Value string `json:"value"`
}

var contextNames = map[byte]string{
	0x00: "none", 0x01: "resource part", 0x02: "resource advertisement", 0x03: "resource part request",
	0x04: "resource hashmap update", 0x05: "resource proof", 0x06: "resource cancelled by sender",
	0x07: "resource cancelled by receiver", 0x08: "cache request", 0x09: "request", 0x0A: "response",
	0x0B: "path response", 0x0C: "command", 0x0D: "command status", 0x0E: "channel",
	0xFA: "keepalive", 0xFB: "link identify", 0xFC: "link close", 0xFD: "link packet proof",
	0xFE: "link round-trip time", 0xFF: "link request proof",
}

const (
	contextResource     = 0x01
	contextCacheRequest = 0x08
	contextKeepalive    = 0xFA

	fullHashLen   = 32
	keyLen        = 32
	ivLen         = aes.BlockSize
	hmacLen       = 32
	signallingLen = 3
	prStampExtLen = 2 + stampLen // marker, flags, stamp
	// A link request whose key was not worked on reaches this about once in 2^9
	minLinkStampValue = 10
)

// dissector hands out consecutive fields, so they always cover the packet.
type dissector struct {
	raw     []byte
	at      int
	payload bool
	out     []Field
}

func (d *dissector) left() int { return len(d.raw) - d.at }

func (d *dissector) add(name string, n int, value, note string) *Field {
	d.out = append(d.out, Field{Name: name, Offset: d.at, Len: n, Payload: d.payload, Value: value, Note: note})
	d.at += n
	return &d.out[len(d.out)-1]
}

// rest labels whatever remains, if anything does.
func (d *dissector) rest(name, value, note string) {
	if d.left() > 0 {
		d.add(name, d.left(), value, note)
	}
}

// Dissect labels every byte of a packet: the fields are in order, and leave
// no gaps. Encrypted parts are only named, as no key is available.
func Dissect(p *Packet) []Field {
	d := &dissector{raw: p.Raw}
	d.header(p)
	d.payload = true
	switch p.Type {
	case TypeAnnounce:
		d.announce(p)
	case TypeLinkRequest:
		d.linkRequest(p)
	case TypeProof:
		d.proof(p)
	default:
		d.data(p)
	}
	return d.out
}

func (d *dissector) header(p *Packet) {
	pick := func(set bool, yes, no string) string {
		if set {
			return yes
		}
		return no
	}
	bit := func(mask byte) string { return pick(p.Flags&mask != 0, "1", "0") }
	ctxFlag := pick(p.ContextFlag, "set", "not set")
	if p.Type == TypeAnnounce {
		ctxFlag = pick(p.ContextFlag, "carries a ratchet key", "no ratchet key")
	}
	d.add("Flags", 1, fmt.Sprintf("%s to a %s destination", p.Type, p.DestType), "").Bits = []Bits{
		{"Access code (IFAC)", "7", bit(flagIFAC), pick(p.Flags&flagIFAC != 0, "present", "none")},
		{"Header type", "6", bit(flagHeader2), pick(p.Header2, "2: with transport ID", "1: without transport ID")},
		{"Context flag", "5", bit(flagContext), ctxFlag},
		{"Propagation", "4", bit(flagTransport), pick(p.Transport, "transport", "broadcast")},
		{"Destination type", "2-3", fmt.Sprintf("%02b", byte(p.DestType)), p.DestType.String()},
		{"Packet type", "0-1", fmt.Sprintf("%02b", byte(p.Type)), p.Type.String()},
	}
	d.add("Hops", 1, fmt.Sprint(p.Hops), "Relays it had passed when heard; each one adds 1")
	if p.Header2 {
		note := "The transport node that is to relay it next"
		if p.Type == TypeAnnounce {
			note = "The transport node that relayed this copy"
		}
		d.add("Transport ID", HashLen, "", note).Ref = "identity"
	}
	switch {
	case p.DestType == DestLink:
		d.add("Link ID", HashLen, "", "The link it belongs to: the hash of the link request that opened it")
	case p.Type == TypeProof:
		d.add("Proved packet", HashLen, "", "Truncated hash of the packet this proves was received")
	default:
		f := d.add("Destination", HashLen, "", "Destination hash")
		f.Ref, f.Label = "destination", WellKnownPlain(p.Dest)
	}
	ctx, ok := contextNames[p.Context]
	if !ok {
		ctx = "unknown"
	}
	d.add("Context", 1, ctx, "What the packet is for")
}

func (d *dissector) announce(p *Packet) {
	a, err := ParseAnnounce(p)
	if err != nil {
		d.rest("Data", "", "Too short to be an announce")
		return
	}
	d.add("Encryption key", keyLen, "", "X25519 public key, the first half of the identity")
	d.add("Signing key", keyLen, "", "Ed25519 public key, the second half of the identity")
	name := WellKnownName(a.NameHash)
	if name == "" {
		name = "not a name Rradmon knows"
	}
	d.add("Name hash", nameHashLen, name, "Hash of the app and aspects this destination is for")
	d.add("Random", randomHashLen-5, "", "Makes each announce different")
	emitted := "not a plausible time"
	if !a.Emitted.IsZero() {
		emitted = a.Emitted.UTC().Format("2006-01-02 15:04:05 UTC")
	}
	d.add("Time made", 5, emitted, "By the announcing node's own clock")
	if a.Ratchet != nil {
		d.add("Ratchet key", ratchetLen, "", "X25519 public key that senders use for now, replaced regularly")
	}
	d.add("Signature", sigLen, a.Validity.String(), "Ed25519, over the destination hash and everything here but the signature")
	if len(a.AppData) > 0 {
		value := DescribeAnnounce(a.NameHash, a.AppData).Summary
		if t := printable(a.AppData); t != "" {
			value += "\nAs text: " + t
		}
		d.add("App data", len(a.AppData), value, "What the app says about itself; not encrypted")
	}
	if a.Stamp != nil {
		d.rest("Network stamp", fmt.Sprintf("value %.2f · link requests cost %g", a.Stamp.Value, a.Stamp.LRCost),
			"Proof of work (RNS 1.6 and later): marker, flags, 14-byte stamp, and the cost asked of link requests")
	}
}

func (d *dissector) linkRequest(p *Packet) {
	if n := len(p.Data); n != 2*keyLen && n != 2*keyLen+signallingLen {
		d.rest("Data", "", "Not the size of a link request")
		return
	}
	value := ""
	if v := StampValue(append(bytes.Clone(p.Dest), p.Data[keyLen:2*keyLen]...), p.Data[:keyLen]); v >= minLinkStampValue {
		value = fmt.Sprintf("also a stamp of value %.2f", v)
	}
	d.add("Encryption key", keyLen, value, "X25519 public key made for this link; from RNS 1.6 it also serves as the request's proof of work")
	d.add("Signing key", keyLen, "", "Ed25519 public key made for this link")
	d.signalling()
}

// signalling is the link's MTU and mode, 3 bytes; older versions send none.
func (d *dissector) signalling() {
	if d.left() != signallingLen {
		return
	}
	b := d.raw[d.at:]
	mode := b[0] >> 5
	mtu := int(b[0]&0x1F)<<16 | int(b[1])<<8 | int(b[2])
	name, ok := map[byte]string{0: "AES-128-CBC", 1: "AES-256-CBC", 2: "AES-256-GCM"}[mode]
	if !ok {
		name = "reserved"
	}
	d.add("Link settings", signallingLen, fmt.Sprintf("MTU %d bytes · %s", mtu, name), "").Bits = []Bits{
		{"Encryption", "21-23", fmt.Sprintf("%03b", mode), name},
		{"MTU", "0-20", fmt.Sprintf("%021b", mtu), fmt.Sprintf("%d bytes", mtu)},
	}
}

func (d *dissector) proof(p *Packet) {
	n := len(p.Data)
	link := p.DestType == DestLink
	switch {
	case link && p.Context == ContextLRProof && (n == sigLen+keyLen || n == sigLen+keyLen+signallingLen):
		d.add("Signature", sigLen, "", "By the destination's identity, over the link ID, the link's keys and its settings; needs that identity's key to check")
		d.add("Encryption key", keyLen, "", "X25519 public key the destination made for this link")
		d.signalling()
	case link && p.Context == ContextResourceProof && n == 2*fullHashLen:
		d.add("Resource hash", fullHashLen, "", "The transfer that arrived")
		d.add("Proof", fullHashLen, "", "Hash that only a receiver of the whole transfer can work out")
	case p.Context != ContextResourceProof && p.Context != ContextLRProof && n == fullHashLen+sigLen:
		d.add("Packet hash", fullHashLen, "", "Full hash of the packet this proves was received")
		d.add("Signature", sigLen, "", "Ed25519, by the receiver, over the packet hash")
	case !link && n == sigLen:
		d.add("Signature", sigLen, "", "Ed25519, by the receiver, over the proved packet's full hash")
	default:
		d.rest("Data", "", "Not a proof format Rradmon knows")
	}
}

func (d *dissector) data(p *Packet) {
	if len(p.Data) == 0 {
		return
	}
	switch {
	case p.Context == contextCacheRequest:
		d.rest("Packet hash", "", "The packet asked for from a cache; not encrypted")
	case p.DestType == DestLink && p.Context == contextKeepalive:
		value := ""
		switch {
		case bytes.Equal(p.Data, []byte{0xFF}):
			value = "are you there?"
		case bytes.Equal(p.Data, []byte{0xFE}):
			value = "still here"
		}
		d.rest("Keepalive", value, "Keeps an idle link open; not encrypted")
	case p.DestType == DestLink && p.Context == contextResource:
		d.rest("Resource part", "", "A piece of a larger transfer, which was encrypted as a whole")
	case p.DestType == DestPlain:
		d.plain(p)
	default:
		d.encrypted(p)
	}
}

func (d *dissector) plain(p *Packet) {
	switch n := len(p.Data); {
	case WellKnownPlain(p.Dest) == "rnstransport.path.request" && n > HashLen:
		sought := p.Data[:HashLen]
		d.add("Path wanted to", HashLen, "", "The destination the sender is looking for").Ref = "destination"
		if n > 2*HashLen {
			d.add("Asked by", HashLen, "", "Transport ID of the node asking").Ref = "identity"
		}
		tag := p.Data[d.at-(len(p.Raw)-n):]
		tag = tag[:min(len(tag), HashLen)]
		d.add("Tag", len(tag), "", "Random; lets nodes drop copies of the same request")
		if d.left() == prStampExtLen && d.raw[d.at] == stampExtMarker {
			v := StampValue(append(bytes.Clone(sought), tag...), d.raw[d.at+2:])
			d.rest("Network stamp", fmt.Sprintf("value %.2f", v), "Proof of work (RNS 1.6 and later): marker, flags, 14-byte stamp")
		}
		d.rest("Extra data", "", "Ignored by RNS")
	case WellKnownPlain(p.Dest) == "rnstransport.tunnel.synthesize" && n >= 2*keyLen+fullHashLen+HashLen+sigLen:
		d.add("Public key", 2*keyLen, "", "Identity of the transport node opening the tunnel")
		d.add("Interface hash", fullHashLen, "", "The interface the tunnel is for")
		d.add("Random", HashLen, "", "")
		d.add("Signature", sigLen, "", "Ed25519, by that identity")
		d.rest("Details", "", "What the node says about itself (RNS 1.6 and later)")
	default:
		value := ""
		if t := printable(p.Data); t != "" {
			value = "As text: " + t
		}
		d.rest("Data", value, "Sent to a plain destination, so not encrypted")
	}
}

// encrypted labels an RNS token: IV, ciphertext and HMAC, after the sender's
// one-time key when the destination is an identity's.
func (d *dissector) encrypted(p *Packet) {
	key := 0
	if p.DestType == DestSingle {
		key = keyLen
	}
	ct := len(p.Data) - key - ivLen - hmacLen
	if ct < aes.BlockSize || ct%aes.BlockSize != 0 {
		d.rest("Data", "", "Not the size of an encrypted Reticulum message, so its layout is not known")
		return
	}
	if key > 0 {
		d.add("One-time key", key, "", "X25519 public key the sender made for this packet; it does not say who sent it")
	}
	d.add("IV", ivLen, "", "Random start value for the encryption")
	d.add("Encrypted data", ct, fmt.Sprintf("%d to %d bytes before encryption", ct-aes.BlockSize, ct-1),
		"AES-CBC; only the two ends can read it")
	d.add("HMAC", hmacLen, "", "SHA-256 code that shows the receiver nothing was changed")
}

// printable returns b as text if all of it reads as text, else "".
func printable(b []byte) string {
	s := string(b)
	if t := clean(s); t != "" && t == strings.TrimSpace(s) {
		return t
	}
	return ""
}
