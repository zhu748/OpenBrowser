package processes

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
)

// Exercise the real owned supervisor/watchdog child path, not just the
// argument-building helper. The executable is a synthetic subprocess that
// captures arguments; this proves delivery and cleanup, not browser rendering.
func TestOpenBlankPageActualChildArguments(t *testing.T) {
	e := setup(t)
	for _, f := range []Family{Chromium, Firefox} {
		spec := e.spec(t, string(f)+"-blank", "", f)
		for _, requested := range []bool{true, false, true} {
			spec.OpenBlankPage = requested
			argFile := filepath.Join(spec.DataDir, "args.json")
			if err := os.Remove(argFile); err != nil && !os.IsNotExist(err) {
				t.Fatal(err)
			}
			state, err := e.s.Start(t.Context(), spec)
			if err != nil || state.State != Running {
				t.Fatalf("%+v %v", state, err)
			}
			dir, err := filepath.EvalSymlinks(spec.DataDir)
			if err != nil {
				t.Fatal(err)
			}
			want := []string{"--user-data-dir=" + dir}
			if f == Firefox {
				want = []string{"--no-remote", "--profile", dir}
				if runtime.GOOS == "windows" {
					want = append(want, "-wait-for-browser")
				}
			}
			if requested {
				want = append(want, "about:blank")
			}
			var got []string
			eventually(t, "child reported exact argv", func() bool {
				b, err := os.ReadFile(argFile)
				return err == nil && json.Unmarshal(b, &got) == nil
			})
			if !reflect.DeepEqual(want, got) {
				t.Fatalf("wanted %q, got %q", want, got)
			}
			if err = e.s.Stop(t.Context(), spec.ProfileID); err != nil {
				t.Fatal(err)
			}
		}
	}
}
