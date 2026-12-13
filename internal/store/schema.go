package store

// Times are Unix milliseconds. Hashes are raw bytes: packet hashes and
// destination/identity hashes are 16 bytes (Reticulum's truncated length).
// See docs/spec-v0.md §7.
var migrations = []string{
	// 1: initial schema
	`
CREATE TABLE networks (
	id      INTEGER PRIMARY KEY,
	slug    TEXT NOT NULL UNIQUE,
	freq_hz INTEGER NOT NULL,
	bw_hz   INTEGER NOT NULL,
	sf      INTEGER NOT NULL,
	cr      INTEGER NOT NULL
);

CREATE TABLE observers (
	id         INTEGER PRIMARY KEY,
	ext_id     TEXT NOT NULL UNIQUE,
	name       TEXT,
	source     TEXT,
	lat        REAL,
	lon        REAL,
	first_seen INTEGER NOT NULL,
	last_seen  INTEGER NOT NULL
);

CREATE TABLE packets (
	id         INTEGER PRIMARY KEY,
	network_id INTEGER NOT NULL REFERENCES networks(id),
	hash       BLOB NOT NULL,
	first_seen INTEGER NOT NULL,
	last_seen  INTEGER NOT NULL,
	pkt_type   INTEGER NOT NULL,
	dest_type  INTEGER NOT NULL,
	context    INTEGER NOT NULL,
	dest_hash  BLOB NOT NULL,
	data_len   INTEGER NOT NULL,
	ifac       INTEGER NOT NULL DEFAULT 0,
	rx_count   INTEGER NOT NULL DEFAULT 0,
	payload    BLOB,
	h1         BLOB,
	h2         BLOB,
	repeat_of  INTEGER REFERENCES packets(id) ON DELETE SET NULL,
	tx_identity BLOB
);
CREATE INDEX packets_hash ON packets(network_id, hash, first_seen);
CREATE INDEX packets_dest ON packets(dest_hash, first_seen);
CREATE INDEX packets_first_seen ON packets(first_seen);
CREATE INDEX packets_h1 ON packets(h1) WHERE h1 IS NOT NULL;
CREATE INDEX packets_h2 ON packets(h2) WHERE h2 IS NOT NULL;

CREATE TABLE receptions (
	id           INTEGER PRIMARY KEY,
	packet_id    INTEGER NOT NULL REFERENCES packets(id) ON DELETE CASCADE,
	observer_id  INTEGER NOT NULL REFERENCES observers(id),
	t_rx         INTEGER NOT NULL,
	t_obs        INTEGER,
	rssi         REAL,
	snr          REAL,
	hops         INTEGER,          -- NULL for an orphaned second half
	header2      INTEGER,
	transport    INTEGER,
	transport_id BLOB,
	frames       INTEGER NOT NULL,
	partial      INTEGER NOT NULL DEFAULT 0,
	delay_ms     INTEGER NOT NULL,
	tx_identity  BLOB
);
CREATE INDEX receptions_packet ON receptions(packet_id);
CREATE INDEX receptions_observer ON receptions(observer_id, t_rx);
CREATE INDEX receptions_t ON receptions(t_rx);
CREATE INDEX receptions_tx ON receptions(tx_identity, t_rx) WHERE tx_identity IS NOT NULL;

CREATE TABLE destinations (
	hash           BLOB PRIMARY KEY,
	identity_hash  BLOB,
	name_hash      BLOB,
	app_name       TEXT,
	display_name   TEXT,
	first_seen     INTEGER NOT NULL,
	last_seen      INTEGER NOT NULL,
	announce_count INTEGER NOT NULL DEFAULT 0,
	last_hops      INTEGER,
	lat            REAL,
	lon            REAL,
	pos_source     TEXT
);
CREATE INDEX destinations_identity ON destinations(identity_hash);

CREATE TABLE announces (
	id            INTEGER PRIMARY KEY,
	packet_id     INTEGER NOT NULL UNIQUE REFERENCES packets(id) ON DELETE CASCADE,
	dest_hash     BLOB NOT NULL,
	identity_hash BLOB NOT NULL,
	public_key    BLOB NOT NULL,
	name_hash     BLOB NOT NULL,
	random_hash   BLOB NOT NULL,
	ratchet       BLOB,
	app_data      BLOB,
	t_rx          INTEGER NOT NULL,
	hops          INTEGER NOT NULL,
	sig_valid     INTEGER NOT NULL,
	t_announced   INTEGER
);
CREATE INDEX announces_dest ON announces(dest_hash, t_rx);
CREATE INDEX announces_t ON announces(t_rx);

CREATE TABLE channel_stats (
	observer_id  INTEGER NOT NULL REFERENCES observers(id),
	t            INTEGER NOT NULL,
	airtime_s    REAL,
	airtime_l    REAL,
	util_s       REAL,
	util_l       REAL,
	rssi         REAL,
	noise_floor  REAL,
	interference REAL
);
CREATE INDEX channel_stats_obs ON channel_stats(observer_id, t);

-- Orphaned halves of split packets, short frames and unparseable packets.
-- An orphan later matched to a whole packet becomes a partial reception and
-- keeps matched_packet_id here.
CREATE TABLE frame_errors (
	id          INTEGER PRIMARY KEY,
	observer_id INTEGER NOT NULL REFERENCES observers(id),
	t           INTEGER NOT NULL,
	kind        TEXT NOT NULL,
	rssi        REAL,
	snr         REAL,
	len         INTEGER NOT NULL,
	header      INTEGER,
	frame_hash  BLOB,
	data        BLOB,
	matched_packet_id INTEGER REFERENCES packets(id) ON DELETE SET NULL
);
CREATE INDEX frame_errors_obs ON frame_errors(observer_id, t);
CREATE INDEX frame_errors_hash ON frame_errors(frame_hash) WHERE frame_hash IS NOT NULL;

CREATE TABLE node_stats_hourly (
	tx_identity BLOB NOT NULL,
	observer_id INTEGER NOT NULL,
	hour        INTEGER NOT NULL,
	rx_count    INTEGER NOT NULL,
	rssi_sum    REAL NOT NULL,
	rssi_min    REAL NOT NULL,
	rssi_max    REAL NOT NULL,
	snr_sum     REAL NOT NULL,
	snr_min     REAL NOT NULL,
	snr_max     REAL NOT NULL,
	announces   INTEGER NOT NULL,
	PRIMARY KEY (tx_identity, observer_id, hour)
);

CREATE TABLE settings (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
`,
	// 2: observer status as reported (MQTT status message, or the local RNode)
	`
ALTER TABLE observers ADD COLUMN online      INTEGER;
ALTER TABLE observers ADD COLUMN firmware    TEXT;
ALTER TABLE observers ADD COLUMN software    TEXT;
ALTER TABLE observers ADD COLUMN status_t    INTEGER;  -- when the last status arrived
ALTER TABLE observers ADD COLUMN status_json TEXT;     -- the last status message, as received
`,
	// 3: partly heard transmissions. Identical unmatched orphans heard by
	// several observers share a group (the first orphan's id). A PROOF whose
	// packet no observer heard whole is flagged, and linked to the orphan
	// group it most likely proves (a heuristic: the latest unlinked group in
	// the 15 s before the proof).
	`
ALTER TABLE frame_errors ADD COLUMN group_id INTEGER;
ALTER TABLE frame_errors ADD COLUMN proof_packet_id INTEGER REFERENCES packets(id) ON DELETE SET NULL;
ALTER TABLE packets ADD COLUMN proves_unheard INTEGER;
ALTER TABLE packets ADD COLUMN proves_orphan INTEGER;
CREATE INDEX frame_errors_group ON frame_errors(group_id);
`,
	// 4: the full 32-byte packet hash, as RNS shows it (packet.get_hash()),
	// so a packet can be looked up by the hash its sender logged
	`
ALTER TABLE packets ADD COLUMN full_hash BLOB;
CREATE INDEX packets_full_hash ON packets(full_hash) WHERE full_hash IS NOT NULL;
`,
	// 5: what announces say about a destination: a one-line summary of its
	// app data, and the height that interface-discovery announces give with
	// their position (lat, lon and pos_source already exist)
	`
ALTER TABLE destinations ADD COLUMN info TEXT;
ALTER TABLE destinations ADD COLUMN height REAL;
ALTER TABLE destinations ADD COLUMN info_t INTEGER;  -- announce time the info came from
`,
	// 6: summaries now start with the app label and give discovery positions;
	// clear them so they are rebuilt from each destination's latest announce
	`
UPDATE destinations SET info = NULL, info_t = NULL;
`,
	// 7: positions set by hand by the admin, per node (identity). A pin wins
	// over an announced position.
	`
CREATE TABLE node_pins (
	identity_hash BLOB PRIMARY KEY,
	lat           REAL NOT NULL,
	lon           REAL NOT NULL,
	height        REAL,
	note          TEXT,
	set_t         INTEGER NOT NULL
);
`,
	// 8: 0,0 is how an unset position is sent, so it is no position at all;
	// and observer positions set by hand (they win over a reported one)
	`
UPDATE destinations SET lat = NULL, lon = NULL, height = NULL, pos_source = NULL WHERE lat = 0 AND lon = 0;
UPDATE observers SET lat = NULL, lon = NULL WHERE lat = 0 AND lon = 0;
UPDATE destinations SET info = NULL, info_t = NULL WHERE info LIKE '%0.00000, 0.00000%';
ALTER TABLE observers ADD COLUMN pin_lat REAL;
ALTER TABLE observers ADD COLUMN pin_lon REAL;
ALTER TABLE observers ADD COLUMN pin_height REAL;
ALTER TABLE observers ADD COLUMN pin_note TEXT;
ALTER TABLE observers ADD COLUMN pin_t INTEGER;
`,
	// 9: names set by hand by the admin, per node (identity). A name set by
	// hand is shown instead of the announced one.
	`
CREATE TABLE node_names (
	identity_hash BLOB PRIMARY KEY,
	name          TEXT NOT NULL,
	set_t         INTEGER NOT NULL
);
`,
	// 10: rrcd hubs (rrc.hub, name hash ac9fd3a81e4036f86e1d) are now known and
	// their CBOR app data read. Hubs announce rarely (by default only when
	// started), so name the ones already stored and rebuild their summaries
	// and names from their latest announce.
	`
UPDATE destinations SET app_name = 'rrc.hub', info = NULL, info_t = NULL
	WHERE name_hash = X'ac9fd3a81e4036f86e1d';
`,
	// 11: more well-known apps (see reticulum.wellKnownNames): name the
	// destinations already stored and rebuild their summaries and names from
	// their latest announce
	`
UPDATE destinations SET app_name = CASE hex(name_hash)
		WHEN 'D11F60FDEF3493FF0588' THEN 'lxst.telephony'
		WHEN 'DB370F50A7F92E5E51F6' THEN 'call.audio'
		WHEN '3E4BCDFC941D6F4FC33E' THEN 'rncp.receive'
		WHEN '9C4442C20C25B02A7659' THEN 'rnx.execute'
		WHEN 'E8126712FFBD9C8CE5E0' THEN 'rnsh'
		WHEN '31436BDE96387D60F4F5' THEN 'retibbs.bbs'
		WHEN 'ADFEE72EB5FDAAE1F30C' THEN 'rnstransport.network'
	END, info = NULL, info_t = NULL
	WHERE hex(name_hash) IN ('D11F60FDEF3493FF0588', 'DB370F50A7F92E5E51F6',
		'3E4BCDFC941D6F4FC33E', '9C4442C20C25B02A7659', 'E8126712FFBD9C8CE5E0',
		'31436BDE96387D60F4F5', 'ADFEE72EB5FDAAE1F30C');
`,
	// 12: network stamps (RNS 1.6+). A stamped announce's app data ends in an
	// 18-byte extension holding the stamp and the link request cost. app_data
	// now holds the app data without it (as RNS gives it to apps); the
	// extension, the stamp's value and the cost are kept apart. Announces
	// stored before are split when the database is opened (splitOldStamps).
	`
ALTER TABLE announces ADD COLUMN stamp       BLOB;  -- the 18-byte extension, as sent
ALTER TABLE announces ADD COLUMN stamp_value REAL;
ALTER TABLE announces ADD COLUMN lr_cost     REAL;  -- link request cost asked for, 0 for none
`,
	// 13: urns.probe (see reticulum.wellKnownNames): name the destinations
	// already stored and rebuild their summaries from their latest announce
	`
UPDATE destinations SET app_name = 'urns.probe', info = NULL, info_t = NULL
	WHERE hex(name_hash) = '5789EB59DD46F341350F';
`,
}
