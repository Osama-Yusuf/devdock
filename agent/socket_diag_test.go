package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestDiagListener(t *testing.T) {
	b := make([]byte, 92)
	b[0] = 2
	binary.BigEndian.PutUint16(b[4:], 53)
	copy(b[8:], []byte{192, 0, 2, 1})
	o := binary.NativeEndian
	o.PutUint32(b[68:], 432)
	o.PutUint16(b[72:], 5)
	o.PutUint16(b[80:], 12)
	o.PutUint16(b[82:], 21)
	o.PutUint64(b[84:], 1<<40)
	inode, p, id := diagListener(b, "udp", map[string]string{"0": "root"})
	if inode != "432" || id != 1<<40 || p != (Port{Port: 53, Addr: "192.0.2.1", Proto: "udp", User: "root"}) {
		t.Fatal(inode, p, id)
	}
	for i := 0; i < len(b); i++ {
		if _, _, id := diagListener(b[:i], "udp", nil); id != 0 {
			t.Fatal(i, id)
		}
	}
	b[0] = 10
	clear(b[8:24])
	b[23] = 1
	if _, p, _ := diagListener(b, "tcp", nil); p.Addr != "::1" {
		t.Fatal(p)
	}
}

func TestGroupCache(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "cgroup.controllers"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	mkdir := func(path string) uint64 {
		d := filepath.Join(root, path)
		if e := os.MkdirAll(d, 0700); e != nil {
			t.Fatal(e)
		}
		st, e := os.Stat(d)
		if e != nil {
			t.Fatal(e)
		}
		return st.Sys().(*syscall.Stat_t).Ino
	}
	id := mkdir("system.slice/ssh.service/child")
	groups := map[string]uint64{"1": id, "init": mkdir("init.scope"), "root": mkdir(".")}
	ports := map[string]Port{"1": {}}
	var c groupCache
	c.label(root, groups, ports)
	if ports["1"].Unit != "ssh.service" || ports["init"].Unit != "" || ports["root"].Unit != "" {
		t.Fatal(ports)
	}
	groups["2"] = mkdir("system.slice/docker-0123456789abcdef.scope")
	c.label(root, groups, ports)
	if ports["2"].Unit != "docker 0123456789ab" {
		t.Fatal(ports)
	}
}
