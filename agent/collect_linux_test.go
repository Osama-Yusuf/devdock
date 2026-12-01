package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMeminfoCache(t *testing.T) {
	path := filepath.Join(t.TempDir(), "meminfo")
	sample := "MemTotal: 8192 kB\nMemAvailable: 4096 kB\nBuffers: 128 kB\nCached: 2048 kB\nSReclaimable: 64 kB\nSwapCached: 32 kB\n"
	if err := os.WriteFile(path, []byte(sample), 0600); err != nil {
		t.Fatal(err)
	}
	m, err := readMeminfo(path)
	if err != nil || m.Cache == nil || *m.Cache != 2240*1024 || m.Used != 4096*1024 {
		t.Fatalf("memory = %+v, err = %v", m, err)
	}
}
