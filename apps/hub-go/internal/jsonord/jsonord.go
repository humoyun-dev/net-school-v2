// Package jsonord JSON.parse va JSON.stringify bilan bir xil bayt beradigan tartibli JSON qiymati.
// PostgreSQL jsonb matni (kalitlar uzunlik bo‘yicha tartiblangan) Nest’da JS obyektiga o‘qilib, o‘zgartirilib qayta yoziladi:
// javob baytlari (va ETag) shu tartibga bog‘liq.
package jsonord

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"sort"
	"strconv"
)

// Obj tartibli JSON obyekti. Set mavjud kalitni joyida yangilaydi, yangisini oxiriga qo‘shadi (JS obyekti kabi).
type Obj struct {
	keys []string
	vals map[string]any
}

func NewObj() *Obj { return &Obj{vals: map[string]any{}} }

func (o *Obj) Len() int          { return len(o.keys) }
func (o *Obj) Keys() []string    { return append([]string(nil), o.keys...) }
func (o *Obj) Get(k string) any  { return o.vals[k] }
func (o *Obj) Has(k string) bool { _, ok := o.vals[k]; return ok }

func (o *Obj) Set(k string, v any) {
	if _, ok := o.vals[k]; !ok {
		o.keys = append(o.keys, k)
	}
	o.vals[k] = v
}

func (o *Obj) Delete(k string) {
	if _, ok := o.vals[k]; !ok {
		return
	}
	delete(o.vals, k)
	for i, key := range o.keys {
		if key == k {
			o.keys = append(o.keys[:i], o.keys[i+1:]...)
			return
		}
	}
}

// Clone yuzaki nusxa (`{...o}`).
func (o *Obj) Clone() *Obj {
	c := &Obj{keys: append([]string(nil), o.keys...), vals: make(map[string]any, len(o.vals))}
	for k, v := range o.vals {
		c.vals[k] = v
	}
	return c
}

// MarshalJSON kalitlarni saqlangan tartibda yozadi (HTML belgilari escape qilinmaydi).
func (o *Obj) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	for i, k := range o.keys {
		if i > 0 {
			b.WriteByte(',')
		}
		key, err := Marshal(k)
		if err != nil {
			return nil, err
		}
		val, err := Marshal(o.vals[k])
		if err != nil {
			return nil, err
		}
		b.Write(key)
		b.WriteByte(':')
		b.Write(val)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

// Marshal JSON.stringify ga mos ixcham matn: HTML escape yo‘q, sonlar float64 (JS Number) sifatida.
func Marshal(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

// Parse JSON.parse kabi o‘qiydi: obyektlar *Obj, massivlar []any, sonlar float64. Butun son kalitlar (`"2"`, `"10"`)
// JS obyektida o‘sish tartibida avval turadi, takroriy kalitning oxirgi qiymati birinchi o‘rnida qoladi.
// shortcut: haddan tashqari katta son (±Inf) JSON.stringify kabi null bo‘ladi.
func Parse(text []byte) (any, error) {
	// json.Valid Go’ning 10000 qavat chegarasini qo‘llaydi (d.Token qo‘llamaydi): value() rekursiyasi stekni to‘ldirib
	// jarayonni o‘ldirmaydi. Qiymatdan keyingi ortiqcha matnni ham rad etadi.
	if !json.Valid(text) {
		return nil, errors.New("jsonord: yaroqsiz JSON")
	}
	d := json.NewDecoder(bytes.NewReader(text))
	d.UseNumber()
	return value(d)
}

func value(d *json.Decoder) (any, error) {
	tok, err := d.Token()
	if err != nil {
		return nil, err
	}
	switch t := tok.(type) {
	case json.Delim:
		if t == '[' {
			out := []any{}
			for d.More() {
				item, err := value(d)
				if err != nil {
					return nil, err
				}
				out = append(out, item)
			}
			_, err := d.Token()
			return out, err
		}
		o := NewObj()
		for d.More() {
			k, err := d.Token()
			if err != nil {
				return nil, err
			}
			item, err := value(d)
			if err != nil {
				return nil, err
			}
			o.Set(k.(string), item)
		}
		if _, err := d.Token(); err != nil {
			return nil, err
		}
		o.indexKeysFirst()
		return o, nil
	case json.Number:
		f, _ := strconv.ParseFloat(string(t), 64)
		if math.IsInf(f, 0) {
			return nil, nil
		}
		return f, nil
	}
	return tok, nil
}

// indexKeysFirst JS massiv-indeks kalitlari ("0", "7", kanonik raqamlar) ni o‘sish tartibida boshiga ko‘chiradi.
func (o *Obj) indexKeysFirst() {
	var index, rest []string
	for _, k := range o.keys {
		if isIndex(k) {
			index = append(index, k)
		} else {
			rest = append(rest, k)
		}
	}
	if len(index) == 0 {
		return
	}
	sort.Slice(index, func(i, j int) bool {
		a, _ := strconv.ParseUint(index[i], 10, 32)
		b, _ := strconv.ParseUint(index[j], 10, 32)
		return a < b
	})
	o.keys = append(index, rest...)
}

func isIndex(k string) bool {
	if k == "0" {
		return true
	}
	if k == "" || k[0] < '1' || k[0] > '9' || len(k) > 10 {
		return false
	}
	for i := 1; i < len(k); i++ {
		if k[i] < '0' || k[i] > '9' {
			return false
		}
	}
	n, _ := strconv.ParseUint(k, 10, 64)
	return n < 4294967295
}
