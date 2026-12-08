package reticulum

import (
	"crypto/sha256"
	"math/big"
	"sort"
)

// Network stamps (RNS 1.6+). A stamped announce ends its app data with an
// 18-byte extension, covered by the signature:
//
//	0xC1 || flags (1) || stamp (14) || link request cost: fraction (1) || integer (1)
//
// The top bit of the last byte is reserved and must be clear; the cost is at
// most 100. The stamp's value is worked out over dest hash || public key ||
// name hash. RNS takes the extension off before an app sees its app data, so
// Rradmon does too. See RNS Identity.validate_announce and Stamps.stamp_value.
const (
	stampExtLen    = 18
	stampExtMarker = 0xC1
	stampLen       = 14
	stampCostCap   = 100
	// MinStampValue is the least value Rradmon takes as a real stamp. RNS
	// strips the extension only if the stamp meets the receiver's required
	// value (23.5 by default from 1.6.2), and never makes a destination stamp
	// below 25 (Transport.DESTINATION_VALUE). App data that merely ends in a
	// well-formed extension by chance reaches 16 about once in 2^15.
	MinStampValue = 16
	// DefaultStampValue is the value RNS 1.6.2 requires of announces by
	// default (Transport.DESTINATION_COST).
	DefaultStampValue = 23.5
)

// Stamp is a network stamp found on an announce.
type Stamp struct {
	Ext    []byte  // the whole 18-byte extension, as sent
	Flags  byte    // reserved for extensions; 0 so far
	Value  float64 // the stamp's value (RNS's fractional "cost" scale)
	LRCost float64 // link request cost the destination asks for; 0 for none
}

// SplitStamp takes a network stamp off the end of an announce's app data.
// It returns the app data as the app sees it (nil if nothing is left) and
// the stamp, or the app data unchanged and nil if it carries no stamp.
func SplitStamp(dest, publicKey, nameHash, appData []byte) ([]byte, *Stamp) {
	n := len(appData)
	if n < stampExtLen {
		return appData, nil
	}
	ext := appData[n-stampExtLen:]
	anchor := ext[stampExtLen-1]
	if ext[0] != stampExtMarker || anchor&0x80 != 0 {
		return appData, nil
	}
	lrCost := float64(int(anchor&0x7F)<<8|int(ext[stampExtLen-2])) / 256
	if lrCost > stampCostCap {
		return appData, nil
	}
	material := make([]byte, 0, len(dest)+len(publicKey)+len(nameHash))
	material = append(append(append(material, dest...), publicKey...), nameHash...)
	v := StampValue(material, ext[2:2+stampLen])
	if v < MinStampValue {
		return appData, nil
	}
	body := appData[:n-stampExtLen]
	if len(body) == 0 {
		body = nil
	}
	return body, &Stamp{Ext: ext, Flags: ext[1], Value: v, LRCost: lrCost}
}

// StampValue is RNS's stamp value of stamp over workblock: the number of
// leading zero bits of SHA-256(workblock || stamp), with a fractional part
// in 1/256ths from the mantissa table (RNS Stamps.stamp_value, 1.6.2).
func StampValue(workblock, stamp []byte) float64 {
	h := sha256.Sum256(append(append([]byte{}, workblock...), stamp...))
	hn := new(big.Int).SetBytes(h[:])
	if hn.Sign() == 0 {
		return 256
	}
	const nb = 34 // mantissa bits + 1
	bl := hn.BitLen()
	lz := 256 - bl
	var mn uint64
	if bl > nb {
		mn = new(big.Int).Rsh(hn, uint(bl-nb)).Uint64()
	} else {
		mn = new(big.Int).Lsh(hn, uint(nb-bl)).Uint64()
	}
	// bisect_right: the number of entries <= mn
	i := sort.Search(len(stampTab), func(i int) bool { return stampTab[i] > mn })
	return float64((lz+1)<<8-i) / 256
}
