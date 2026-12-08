package store

import (
	"database/sql"

	"github.com/dkmr27/Rradmon/internal/reticulum"
)

// migrationSteps are Go steps run after a migration's SQL, in its transaction,
// by migration number.
var migrationSteps = map[int]func(*sql.Tx) error{
	12: splitOldStamps,
}

// splitOldStamps takes network stamps off announces stored before migration
// 12, which kept them in app_data, and clears the summaries of their
// destinations so they are rebuilt from the app data alone.
func splitOldStamps(tx *sql.Tx) error {
	rows, err := tx.Query(`SELECT id, dest_hash, public_key, name_hash, app_data FROM announces
		WHERE length(app_data) >= 18 AND substr(app_data, length(app_data) - 17, 1) = X'C1'`)
	if err != nil {
		return err
	}
	type item struct {
		id   int64
		dest []byte
		body []byte
		st   *reticulum.Stamp
	}
	var items []item
	for rows.Next() {
		var id int64
		var dest, pub, nameHash, appData []byte
		if err := rows.Scan(&id, &dest, &pub, &nameHash, &appData); err != nil {
			rows.Close()
			return err
		}
		if body, st := reticulum.SplitStamp(dest, pub, nameHash, appData); st != nil {
			items = append(items, item{id, dest, body, st})
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, it := range items {
		if _, err := tx.Exec(`UPDATE announces SET app_data = ?, stamp = ?, stamp_value = ?, lr_cost = ? WHERE id = ?`,
			nullBytes(it.body), it.st.Ext, it.st.Value, it.st.LRCost, it.id); err != nil {
			return err
		}
		if _, err := tx.Exec(`UPDATE destinations SET info = NULL, info_t = NULL WHERE hash = ?`, it.dest); err != nil {
			return err
		}
	}
	return nil
}
