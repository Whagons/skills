package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

// The audit entry already identifies the credential. Never send child output,
// arguments, or error details. Reporting is best-effort, including on failure.
func (c *Client) reportCredentialMask(apiKey string, auditID int64) {
	h := *c.http
	if h.Timeout <= 0 || h.Timeout > 2*time.Second {
		h.Timeout = 2 * time.Second
	}
	reporter := Client{base: c.base, http: &h}
	_ = reporter.Mutation("agent.credentials.reportMask", map[string]any{
		"apiKey": apiKey, "audit_id": auditID,
	}, nil)
}

// Only output is filtered. A child must receive the original credential, and
// any intentional handoff to another process should stay inside that child.
func runWithCredentialRedaction(cmd *exec.Cmd, secret string, stdout, stderr io.Writer) (bool, error) {
	root := credentialMatcher(secret)
	out := &maskStream{dst: stdout, state: root}
	errout := &maskStream{dst: stderr, state: root}
	cmd.Stdout, cmd.Stderr = out, errout
	// Descendants may keep their copies of the pipes after the command exits.
	cmd.WaitDelay = 3 * time.Second
	err := cmd.Run()
	flushErr := errors.Join(out.flush(), errout.flush())
	masked := out.masked || errout.masked
	var child *exec.ExitError
	if errors.As(err, &child) {
		code := child.ExitCode()
		if status, ok := child.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			code = 128 + int(status.Signal())
		}
		return masked, &exitCodeError{code: code, err: err}
	}
	return masked, errors.Join(err, flushErr)
}

func credentialMatcher(raw string) *maskNode {
	root := new(maskNode)
	add := func(value string) {
		root.insert(value)
		for _, line := range strings.Split(value, "\n") {
			root.insert(strings.TrimSpace(line))
		}
		// A diagnostic may have JSON-quoted a value, e.g. a multiline PEM.
		var buf bytes.Buffer
		encoder := json.NewEncoder(&buf)
		encoder.SetEscapeHTML(false)
		if encoder.Encode(value) == nil {
			root.insert(buf.String()[1 : buf.Len()-2]) // quotes and trailing newline
		}
		if quoted, err := json.Marshal(value); err == nil {
			root.insert(string(quoted[1 : len(quoted)-1]))
		}
	}
	root.insert(raw)
	root.insert(strings.TrimSpace(raw))
	if !json.Valid([]byte(raw)) {
		add(raw)
	} else {
		// Walk tokens so duplicate keys and long numeric codes retain their
		// original values. Object labels are metadata, not string leaves.
		decoder := json.NewDecoder(strings.NewReader(raw))
		decoder.UseNumber()
		var visit func()
		visit = func() {
			token, _ := decoder.Token() // Validated above.
			switch value := token.(type) {
			case string:
				add(value)
			case json.Number:
				if len(value) >= 6 && strings.Trim(string(value), "0123456789") == "" {
					root.insert(string(value))
				}
			case json.Delim:
				for decoder.More() {
					if value == '{' {
						_, _ = decoder.Token() // key
					}
					visit()
				}
				_, _ = decoder.Token() // closing delimiter
			}
		}
		visit()
	}
	root.link()
	return root
}

// Aho-Corasick: both output streams share this read-only prefix trie. Each
// state's fallback is its longest proper suffix that is also a pattern prefix.
// Keeping only viable prefixes pending avoids buffering long lines or prompts.
type maskNode struct {
	edges        []maskEdge
	fallback     *maskNode
	depth, match int
}

type maskEdge struct {
	b  byte
	to *maskNode
}

func (n *maskNode) child(b byte) *maskNode {
	for _, edge := range n.edges {
		if edge.b == b {
			return edge.to
		}
	}
	return nil
}

func (n *maskNode) insert(s string) {
	for i := 0; i < len(s); i++ {
		next := n.child(s[i])
		if next == nil {
			next = &maskNode{depth: n.depth + 1}
			n.edges = append(n.edges, maskEdge{s[i], next})
		}
		n = next
	}
	n.match = len(s)
}

func (n *maskNode) advance(b byte) *maskNode {
	for {
		if next := n.child(b); next != nil {
			return next
		}
		if n.fallback == nil {
			return n
		}
		n = n.fallback
	}
}

func (root *maskNode) link() {
	queue := []*maskNode{root}
	for i := 0; i < len(queue); i++ {
		n := queue[i]
		for _, edge := range n.edges {
			next := edge.to
			next.fallback = root
			if n != root {
				next.fallback = n.fallback.advance(edge.b)
				next.match = max(next.match, next.fallback.match)
			}
			queue = append(queue, next)
		}
	}
}

type pendingByte struct {
	b    byte
	mask int // length of the longest match starting here
}

type maskStream struct {
	dst       io.Writer
	state     *maskNode
	pending   []pendingByte
	remaining int
	masked    bool
	output    []byte
}

func (w *maskStream) Write(p []byte) (int, error) {
	for _, b := range p {
		w.pending = append(w.pending, pendingByte{b: b})
		w.state = w.state.advance(b)
		if length := w.state.match; length > 0 {
			w.pending[len(w.pending)-length].mask = length
		}
		if len(w.state.edges) == 0 && w.state.fallback != nil {
			w.state = w.state.fallback
		}
	}
	if err := w.emit(len(w.pending) - w.state.depth); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (w *maskStream) flush() error {
	return w.emit(len(w.pending))
}

func (w *maskStream) emit(n int) error {
	w.output = w.output[:0]
	for _, v := range w.pending[:n] {
		if v.mask > 0 && w.remaining == 0 {
			w.output = append(w.output, "[REDACTED]"...)
			w.masked = true
		}
		w.remaining = max(w.remaining, v.mask)
		if w.remaining > 0 {
			w.remaining--
		} else {
			w.output = append(w.output, v.b)
		}
	}
	w.pending = w.pending[:copy(w.pending, w.pending[n:])]
	if len(w.output) == 0 {
		return nil
	}
	written, err := w.dst.Write(w.output)
	if err == nil && written != len(w.output) {
		err = io.ErrShortWrite
	}
	return err
}
