package main

import (
	"bytes"
	"encoding/json"
	"math"
	"strconv"
)

// round rounds like Python's round(v, n): to the nearest, ties to even, on the exact binary value. NaN and ±Inf
// become 0 (JSON can't carry them), and -0 becomes 0.
func round(v float64, n int) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	if n == 0 {
		return math.RoundToEven(v) + 0
	}
	r, err := strconv.ParseFloat(strconv.FormatFloat(v, 'f', n, 64), 64)
	if err != nil {
		return 0
	}
	return r + 0
}

// iround rounds to a whole number (Python's round(v) without digits).
func iround(v float64) int64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return int64(math.RoundToEven(v))
}

// finite: v, or 0 when v is NaN or infinite (encoding/json refuses those).
func finite(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

// appendFloat writes v the way encoding/json does.
func appendFloat(b []byte, v float64) []byte {
	v = finite(v)
	abs := math.Abs(v)
	f := byte('f')
	if abs != 0 && (abs < 1e-6 || abs >= 1e21) {
		f = 'e'
	}
	b = strconv.AppendFloat(b, v, f, -1, 64)
	if f == 'e' { // e-09 -> e-9
		n := len(b)
		if n >= 4 && b[n-4] == 'e' && b[n-3] == '-' && b[n-2] == '0' {
			b[n-2] = b[n-1]
			b = b[:n-1]
		}
	}
	return b
}

// nums is a list of numbers where NaN stands for a missing value: it is written as null.
type nums []float64

func (s nums) MarshalJSON() ([]byte, error) {
	b := make([]byte, 0, 2+len(s)*8)
	b = append(b, '[')
	for i, v := range s {
		if i > 0 {
			b = append(b, ',')
		}
		if math.IsNaN(v) {
			b = append(b, "null"...)
		} else {
			b = appendFloat(b, v)
		}
	}
	return append(b, ']'), nil
}

func nanNums(n int) nums {
	s := make(nums, n)
	for i := range s {
		s[i] = math.NaN()
	}
	return s
}

// kv / ordered: a JSON object that keeps its keys in the order given (a Go map is written sorted by key).
type kv struct {
	K string
	V any
}

type ordered []kv

func (o ordered) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, e := range o {
		if i > 0 {
			b.WriteByte(',')
		}
		k, _ := json.Marshal(e.K)
		b.Write(k)
		b.WriteByte(':')
		v, err := json.Marshal(e.V)
		if err != nil {
			return nil, err
		}
		b.Write(v)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// optF: a number that may be missing (written as null).
func optF(v float64, ok bool) *float64 {
	if !ok {
		return nil
	}
	v = finite(v)
	return &v
}

func ptr[T any](v T) *T { return &v }

// marshal: compact JSON without HTML escaping (smaller, and the page never puts it into HTML unescaped).
func marshal(v any) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(b.Bytes(), "\n"), nil
}
