package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestMaskStream(t *testing.T) {
	const nested = `{"auth":{"values":["tiny","abcde","abcdef","deft","xy"]},"pem":"first line\nsecond line\n","url":"a&b\"c"}`
	for _, test := range []struct{ name, credential, text, want string }{
		{"raw", "opaque-value", "1opaque-value2opaque-value3opaque-val", "1[REDACTED]2[REDACTED]3opaque-val"},
		{"raw newline", "first\r\nsecond\n", "first\nsecond\n", "[REDACTED]\n[REDACTED]\n"},
		{"nested full", nested, nested, "[REDACTED]"},
		{"nested array", nested, "tiny xy", "[REDACTED] [REDACTED]"},
		{"multiline", nested, "PEM first line\nsecond line\nend", "PEM [REDACTED]end"},
		{"individual lines", nested, "first line\nother\nsecond line", "[REDACTED]\nother\n[REDACTED]"},
		{"quoted", nested, `"first line\nsecond line\n" "a&b\"c" "a\u0026b\"c"`, `"[REDACTED]" "[REDACTED]" "[REDACTED]"`},
		{"overlap", nested, "abcdeftrailer", "[REDACTED]railer"},
		{"suffix", `["abcdef","bc"]`, "abcd remainder", "a[REDACTED]d remainder"},
		{"duplicate fields", `{"key":"first","key":"second"}`, "key first second", "key [REDACTED] [REDACTED]"},
		{"numeric codes", `{"auth":{"codes":[123456,12345,9007199254740993]}}`, "123456 12345 9007199254740993", "[REDACTED] 12345 [REDACTED]"},
		{"exact short", `{"test":"ab","empty":""}`, "abcab", "[REDACTED]c[REDACTED]"},
		{"binary", "synthetic", "\x00\xff\x01synthetic\x00\x80", "\x00\xff\x01[REDACTED]\x00\x80"},
		{"empty", "", "unmodified", "unmodified"},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := credentialMatcher(test.credential)
			for step := 1; step <= len(test.text); step++ {
				var out bytes.Buffer
				w := maskStream{dst: &out, state: root}
				for i := 0; i < len(test.text); i += step {
					s := test.text[i:min(i+step, len(test.text))]
					if n, err := w.Write([]byte(s)); n != len(s) || err != nil {
						t.Fatalf("write %d: %v", n, err)
					}
				}
				if err := w.flush(); err != nil {
					t.Fatal(err)
				}
				if out.String() != test.want {
					t.Fatalf("step %d: got %q, want %q", step, out.String(), test.want)
				}
			}
		})
	}
}

func TestMaskStreamDoesNotBufferPrompts(t *testing.T) {
	var out bytes.Buffer
	w := maskStream{dst: &out, state: credentialMatcher("synthetic-token")}
	_, _ = io.WriteString(&w, "Enter your choice: syn")
	if out.String() != "Enter your choice: " {
		t.Fatalf("unrelated bytes delayed or prefix leaked: %q", out.String())
	}
	_, _ = io.WriteString(&w, "thetic-token!")
	if out.String() != "Enter your choice: [REDACTED]!" {
		t.Fatal("expected immediate filtered output")
	}
	large := strings.Repeat("x", 3<<20)
	out.Reset()
	if _, err := io.Copy(&w, io.LimitReader(strings.NewReader(large), int64(len(large)))); err != nil {
		t.Fatal(err)
	}
	if out.String() != large || len(w.pending) != 0 {
		t.Fatal("changed or buffered large line")
	}
}

func TestCredentialRedactionChild(t *testing.T) {
	mode := os.Getenv("TEST_REDACTION_DELIVERY")
	if mode == "" {
		return
	}
	var data []byte
	var err error
	switch mode {
	case "env":
		data = []byte(os.Getenv("TEST_JSON"))
	case "file":
		data, err = os.ReadFile(os.Getenv("WHAGONS_CREDENTIAL_FILE"))
	case "stdin":
		data, err = io.ReadAll(os.Stdin)
	}
	var obj struct{ Token string }
	if err != nil || json.Unmarshal(data, &obj) != nil || obj.Token != "synthetic-token" {
		os.Exit(13)
	}
	fmt.Fprint(os.Stdout, "ok ", obj.Token[:4])
	fmt.Fprint(os.Stdout, obj.Token[4:], "!")
	fmt.Fprint(os.Stderr, "debug ", string(data), " syn")
	os.Exit(42)
}

func TestRunWithCredentialRedaction(t *testing.T) {
	const value = `{"token":"synthetic-token"}`
	for _, mode := range []string{"file", "env", "stdin"} {
		t.Run(mode, func(t *testing.T) {
			cmd := exec.Command(os.Args[0], "-test.run=^TestCredentialRedactionChild$")
			cmd.Env = append(os.Environ(), "TEST_REDACTION_DELIVERY="+mode)
			switch mode {
			case "env":
				cmd.Env = append(cmd.Env, credentialEnv("test", value, "TEST")...)
			case "file":
				path, cleanup, err := writeCredentialFile(value)
				if err != nil {
					t.Fatal(err)
				}
				defer cleanup()
				cmd.Env = append(cmd.Env, "WHAGONS_CREDENTIAL_FILE="+path)
			case "stdin":
				cmd.Stdin = strings.NewReader(value)
			}
			var out, stderr bytes.Buffer
			masked, err := runWithCredentialRedaction(cmd, value, &out, &stderr)
			if !masked {
				t.Fatal("expected mask report")
			}
			var status *exitCodeError
			if !errors.As(err, &status) || status.code != 42 {
				t.Fatalf("child status: %v", err)
			}
			if out.String() != "ok [REDACTED]!" || stderr.String() != "debug [REDACTED] syn" {
				t.Fatalf("output mismatch: %q / %q", out.String(), stderr.String())
			}
		})
	}
}

func TestCredentialRedactionSignalExit(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix shell exit status")
	}
	cmd := exec.Command("sh", "-c", "kill -TERM $$")
	masked, err := runWithCredentialRedaction(cmd, "fixture", io.Discard, io.Discard)
	if masked {
		t.Fatal("unexpected mask report")
	}
	var status *exitCodeError
	if !errors.As(err, &status) || status.code != 143 {
		t.Fatalf("unexpected signal status: %v", err)
	}
}

func TestCredentialMaskReportChild(t *testing.T) {
	if len(os.Args) < 3 || os.Args[len(os.Args)-2] != "--" {
		return
	}
	input, err := io.ReadAll(os.Stdin)
	if err != nil || string(input) != "fixture-token" {
		os.Exit(17)
	}
	switch os.Args[len(os.Args)-1] {
	case "both":
		fmt.Fprintln(os.Stdout, string(input))
		fmt.Fprintln(os.Stderr, string(input))
		os.Exit(43)
	case "stderr":
		fmt.Fprintln(os.Stderr, string(input))
	case "stdout":
		fmt.Fprintln(os.Stdout, string(input))
	case "clean":
		fmt.Fprintln(os.Stdout, "[REDACTED]") // a literal marker is not a hit
	default:
		os.Exit(18)
	}
	os.Exit(0)
}

func TestCredentialMaskReport(t *testing.T) {
	for _, tc := range []struct {
		mode    string
		id      int64
		reports int32
	}{
		{"both", 42, 1},
		{"stderr", 42, 1},
		{"stdout", 42, 1},
		{"clean", 42, 0},
		{"stdout", 0, 0},
		{"stdout", -1, 0},
	} {
		t.Run(fmt.Sprintf("%s_%d", tc.mode, tc.id), func(t *testing.T) {
			var reports atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer synthetic-key" || r.Method != "POST" {
					t.Error("missing authenticated POST")
				}
				switch r.URL.Path {
				case "/api/agent.credentials.get":
					_ = json.NewEncoder(w).Encode(map[string]any{"result": Credential{Value: "fixture-token", AuditID: tc.id}})
				case "/api/agent.credentials.reportMask":
					reports.Add(1)
					body, err := io.ReadAll(r.Body)
					if err != nil || string(body) != `{"audit_id":42}` {
						t.Error("report must contain only the audit id")
					}
					http.Error(w, `{"error":"private error must not be printed"}`, http.StatusForbidden)
				default:
					t.Error("unknown request")
				}
			}))
			defer server.Close()
			client, err := NewClient(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			before := client.http.Timeout
			output, err := captureStdout(t, func() error {
				return runCredentials(client, "synthetic-key", "exec", []string{"fixture", "--via", "stdin", "--", os.Args[0], "-test.run=^TestCredentialMaskReportChild$", "--", tc.mode})
			})
			if tc.mode == "both" {
				var status *exitCodeError
				if !errors.As(err, &status) || status.code != 43 {
					t.Fatalf("child status changed: %v", err)
				}
			} else if err != nil {
				t.Fatalf("report should not fail the child: %v", err)
			}
			if output != "[REDACTED]\n" && !(tc.mode == "stderr" && output == "") {
				t.Errorf("unexpected output %q", output)
			}
			if reports.Load() != tc.reports {
				t.Errorf("reports=%d, want %d", reports.Load(), tc.reports)
			}
			if client.http.Timeout != before {
				t.Error("report changed normal API timeout")
			}
		})
	}
}

type maskTransport func(*http.Request) (*http.Response, error)

func (f maskTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestMaskReportDeadline(t *testing.T) {
	called := false
	client := Client{base: "https://example.test", http: &http.Client{Timeout: 60 * time.Second, Transport: maskTransport(func(r *http.Request) (*http.Response, error) {
		called = true
		deadline, ok := r.Context().Deadline()
		if !ok || time.Until(deadline) > 2*time.Second {
			t.Error("expected a separate short deadline")
		}
		return nil, errors.New("simulated transport failure")
	})}}
	client.reportCredentialMask("synthetic", 23)
	if !called {
		t.Fatal("missing report")
	}
}
