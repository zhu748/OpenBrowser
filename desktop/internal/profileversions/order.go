package profileversions

import (
	"github.com/zhu748/OpenBrowser/desktop/internal/profiledb"
	"regexp"
	"strconv"
	"strings"
)

var (
	chromium = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$`)
	gecko    = regexp.MustCompile(`^v[0-9]+(?:\.[0-9]+){1,3}(?:-(?:alpha|beta|rc)\.[0-9]+)?$`)
)

type version struct {
	base  [4]uint64
	stage uint64
	build uint64
}

func parse(v string, f profiledb.Family) (version, bool) {
	var out version
	switch f {
	case profiledb.Chromium:
		if !chromium.MatchString(v) {
			return out, false
		}
	case profiledb.Firefox:
		if !gecko.MatchString(v) {
			return out, false
		}
		v = strings.TrimPrefix(v, "v")
	default:
		return out, false
	}
	core, stage, has := strings.Cut(v, "-")
	for i, part := range strings.Split(core, ".") {
		n, e := strconv.ParseUint(part, 10, 32)
		if e != nil {
			return out, false
		}
		out.base[i] = n
	}
	out.stage = 4
	if has {
		kind, num, _ := strings.Cut(stage, ".")
		out.stage = map[string]uint64{"alpha": 1, "beta": 2, "rc": 3}[kind]
		n, e := strconv.ParseUint(num, 10, 32)
		if e != nil || out.stage == 0 {
			return out, false
		}
		out.build = n
	}
	return out, true
}
func compare(f profiledb.Family, a, b string) (int, bool) {
	va, ok := parse(a, f)
	if !ok {
		return 0, false
	}
	vb, ok := parse(b, f)
	if !ok {
		return 0, false
	}
	aa := [6]uint64{va.base[0], va.base[1], va.base[2], va.base[3], va.stage, va.build}
	bb := [6]uint64{vb.base[0], vb.base[1], vb.base[2], vb.base[3], vb.stage, vb.build}
	for i := range aa {
		if aa[i] < bb[i] {
			return -1, true
		}
		if aa[i] > bb[i] {
			return 1, true
		}
	}
	return 0, true
}
