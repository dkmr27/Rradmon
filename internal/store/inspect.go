package store

import (
	"database/sql"
	"encoding/hex"
	"errors"

	"github.com/dkmr27/Rradmon/internal/reticulum"
)

// PacketDetail is one packet taken apart for the packet inspector.
type PacketDetail struct {
	ID int64 `json:"id"`
	// Stored: the packet's bytes were kept. If not, Hex and Fields are empty.
	Stored bool `json:"stored"`
	// Hex is the packet as the first complete reception had it (relayed
	// copies differ in flags, hops and transport ID), without the RNode's own
	// frame header byte
	Hex    string            `json:"hex,omitempty"`
	Fields []reticulum.Field `json:"fields,omitempty"`
}

// InspectPacket labels every byte of a stored packet, or returns ErrNotFound.
func (s *Store) InspectPacket(id int64) (*PacketDetail, error) {
	var raw []byte
	err := s.DB.QueryRow(`SELECT payload FROM packets WHERE id = ?`, id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	d := &PacketDetail{ID: id, Stored: raw != nil}
	if raw == nil {
		return d, nil
	}
	p, err := reticulum.Parse(raw)
	if err != nil {
		return nil, err
	}
	d.Hex, d.Fields = hex.EncodeToString(raw), reticulum.Dissect(p)
	for i := range d.Fields {
		f := &d.Fields[i]
		if f.Ref == "" || f.Label != "" {
			continue
		}
		if f.Label, err = s.refName(f.Ref, raw[f.Offset:f.Offset+f.Len]); err != nil {
			return nil, err
		}
	}
	return d, nil
}

// refName names an identity or destination hash, or returns "".
func (s *Store) refName(ref string, hash []byte) (string, error) {
	if ref == "identity" {
		return s.identityName(hash), nil
	}
	var name, app string
	err := s.DB.QueryRow(`SELECT COALESCE(`+manualName("identity_hash")+`, display_name, ''), COALESCE(app_name, '')
		FROM destinations WHERE hash = ?`, hash).Scan(&name, &app)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if name != "" && app != "" {
		return name + " · " + app, nil
	}
	return name + app, nil
}
