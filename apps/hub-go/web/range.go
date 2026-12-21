package web

import (
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// bytesRange send `BYTES_RANGE_REGEXP`.
var bytesRange = regexp.MustCompile(`^ *bytes=`)

type byteRange struct{ start, end, index int64 }

type rangeState int

const (
	rangeOK rangeState = iota
	rangeUnsatisfiable
	rangeMalformed
)

var digits = regexp.MustCompile(`^\d+$`)

// pos range-parser `parsePos`: faqat raqamlar; haddan katta son cheksiz (end uchun size-1 ga qisqartiriladi).
func pos(s string) (int64, bool) {
	if !digits.MatchString(s) {
		return 0, false
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return math.MaxInt64, true
	}
	return n, true
}

// parseRange range-parser@1.3 `combine: true`: buzilgan yozuv malformed (to‘liq javob), bitta ham yaroqli oraliq
// bo‘lmasa unsatisfiable (416), kesishgan va yondosh oraliqlar birlashtiriladi.
func parseRange(size int64, header string) ([]byteRange, rangeState) {
	_, list, ok := strings.Cut(header, "=")
	if !ok {
		return nil, rangeMalformed
	}
	var ranges []byteRange
	for i, item := range strings.Split(list, ",") {
		dash := strings.IndexByte(item, '-')
		if dash < 0 {
			return nil, rangeMalformed
		}
		startStr, endStr := strings.TrimSpace(item[:dash]), strings.TrimSpace(item[dash+1:])
		start, startOK := pos(startStr)
		end, endOK := pos(endStr)
		switch {
		case startStr == "":
			start, startOK = size-end, endOK
			end = size - 1
		case endStr == "":
			end, endOK = size-1, true
		}
		if end > size-1 {
			end = size - 1
		}
		if !startOK || !endOK {
			return nil, rangeMalformed
		}
		if start > end || start < 0 {
			continue
		}
		ranges = append(ranges, byteRange{start, end, int64(i)})
	}
	if len(ranges) < 1 {
		return nil, rangeUnsatisfiable
	}
	return combine(ranges), rangeOK
}

func combine(ranges []byteRange) []byteRange {
	sort.SliceStable(ranges, func(a, b int) bool { return ranges[a].start < ranges[b].start })
	j := 0
	for _, rg := range ranges[1:] {
		if rg.start > ranges[j].end+1 {
			j++
			ranges[j] = rg
		} else if rg.end > ranges[j].end {
			ranges[j].end = rg.end
			ranges[j].index = min(ranges[j].index, rg.index)
		}
	}
	ranges = ranges[:j+1]
	sort.SliceStable(ranges, func(a, b int) bool { return ranges[a].index < ranges[b].index })
	return ranges
}
