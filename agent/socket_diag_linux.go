package main

import (
	"encoding/binary"
	"syscall"
)

const (
	netlinkSockDiag  = 4
	sockDiagByFamily = 20
	tcpListen        = 10
	tcpClose         = 7 // Unconnected UDP sockets.
)

var listenerGroups groupCache

func dumpListeners(users map[string]string, ports map[string]Port) (map[string]uint64, bool) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, netlinkSockDiag)
	if err != nil {
		return nil, false
	}
	defer syscall.Close(fd)
	if syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &syscall.Timeval{Sec: 1}) != nil {
		return nil, false
	}
	groups := map[string]uint64{}
	buf := make([]byte, 65536)
	for _, family := range []byte{syscall.AF_INET, syscall.AF_INET6} {
		for _, proto := range []byte{syscall.IPPROTO_TCP, syscall.IPPROTO_UDP} {
			req := make([]byte, 72)
			o := binary.NativeEndian
			o.PutUint32(req, 72)
			o.PutUint16(req[4:], sockDiagByFamily)
			o.PutUint16(req[6:], syscall.NLM_F_REQUEST|syscall.NLM_F_DUMP)
			req[16], req[17] = family, proto
			name, state := "tcp", tcpListen
			if proto == syscall.IPPROTO_UDP {
				name, state = "udp", tcpClose
			}
			o.PutUint32(req[20:], 1<<state)
			if syscall.Sendto(fd, req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}) != nil {
				return groups, false
			}
		receive:
			for {
				n, from, e := syscall.Recvfrom(fd, buf, 0)
				if e != nil || n == 0 {
					return groups, false
				}
				if peer, ok := from.(*syscall.SockaddrNetlink); !ok || peer.Pid != 0 {
					continue
				}
				msgs, e := syscall.ParseNetlinkMessage(buf[:n])
				if e != nil {
					return groups, false
				}
				for _, m := range msgs {
					switch m.Header.Type {
					case syscall.NLMSG_DONE:
						break receive
					case syscall.NLMSG_ERROR:
						return groups, false
					case sockDiagByFamily:
						if len(m.Data) < 2 || int(m.Data[1]) != state {
							continue
						}
						inode, p, id := diagListener(m.Data, name, users)
						if inode != "" {
							ports[inode] = p
							if id != 0 {
								groups[inode] = id
							}
						}
					}
				}
			}
		}
	}
	return groups, true
}
