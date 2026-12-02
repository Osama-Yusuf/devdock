package main

import (
	"encoding/binary"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
)

// inet_diag_msg followed by aligned netlink attributes.
func diagListener(b []byte, proto string, users map[string]string) (string, Port, uint64) {
	if len(b) < 72 || (b[0] != 2 && b[0] != 10) {
		return "", Port{}, 0
	}
	ip := net.IP(b[8:24])
	if b[0] == 2 {
		ip = ip[:4]
	}
	p := Port{Port: int(binary.BigEndian.Uint16(b[4:])), Proto: proto}
	if !ip.IsUnspecified() {
		p.Addr = ip.String()
	}
	order := binary.NativeEndian
	uid := strconv.FormatUint(uint64(order.Uint32(b[64:])), 10)
	p.User = users[uid]
	if p.User == "" {
		p.User = uid
	}
	inode := strconv.FormatUint(uint64(order.Uint32(b[68:])), 10)
	for a := b[72:]; len(a) >= 4; {
		n := int(order.Uint16(a))
		step := (n + 3) &^ 3
		if n < 4 || step > len(a) {
			break
		}
		if order.Uint16(a[2:]) == 21 && n == 12 {
			return inode, p, order.Uint64(a[4:])
		}
		a = a[step:]
	}
	return inode, p, 0
}

var containerID = regexp.MustCompile(`^[a-f0-9]{64}$`)
var scopeID = regexp.MustCompile(`^(docker-|cri-containerd-|crio-)([a-f0-9]{12})[a-f0-9]+\.scope$`)

func groupName(path string) string {
	for path != "." && path != "/" {
		n := filepath.Base(path)
		if n == "init.scope" {
			return ""
		}
		if containerID.MatchString(n) && filepath.Base(filepath.Dir(path)) == "docker" {
			return "docker " + n[:12]
		}
		if strings.HasPrefix(n, "pod") && strings.Contains(path, "/kubepods/") && len(n) > 3 {
			return "pod " + n[3:min(len(n), 15)]
		}
		if m := scopeID.FindStringSubmatch(n); m != nil {
			return strings.TrimSuffix(m[1], "-") + " " + m[2]
		}
		if strings.HasSuffix(n, ".service") || strings.HasSuffix(n, ".scope") {
			return n
		}
		if strings.Contains(n, "pod") && strings.HasSuffix(n, ".slice") {
			if i := strings.LastIndex(n, "-pod"); i >= 0 {
				id := strings.TrimSuffix(n[i+4:], ".slice")
				return "pod " + id[:min(12, len(id))]
			}
		}
		path = filepath.Dir(path)
	}
	return ""
}

type groupCache struct {
	sync.Mutex
	names map[uint64]string
}

func (c *groupCache) label(root string, groups map[string]uint64, ports map[string]Port) {
	c.Lock()
	defer c.Unlock()
	rebuilt := false
	for inode, id := range groups {
		p := ports[inode]
		if id == 0 || p.PID != 0 {
			continue
		}
		if _, ok := c.names[id]; !ok && !rebuilt {
			rebuilt = true
			c.names = map[uint64]string{}
			if _, err := os.Stat(filepath.Join(root, "cgroup.controllers")); err == nil {
				filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
					if err == nil && d.IsDir() {
						if st, e := d.Info(); e == nil {
							c.names[st.Sys().(*syscall.Stat_t).Ino] = groupName(strings.TrimPrefix(path, root))
						}
					}
					return nil
				})
			}
		}
		p.Unit = c.names[id]
		c.names[id] = p.Unit
		ports[inode] = p
	}
}
