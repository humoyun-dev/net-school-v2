// Package hubstatus o'quvchi oynasiga helperning so'nggi hub hisobotidan bitta ochiq natijani beradi.
package hubstatus

import "time"

type State string

const (
	FileName                = "hub-status"
	MaxAge                  = 75 * time.Second
	Online            State = "online"
	ReportFailed      State = "report_failed"
	ConfigUnavailable State = "config_unavailable"
)

func (s State) valid() bool {
	return s == Online || s == ReportFailed || s == ConfigUnavailable
}
