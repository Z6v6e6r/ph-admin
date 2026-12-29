"""Offline child/parent contract. Requires a local build and no external service."""
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
CHILD = """
const {writerStopped}=require('./dist/scheduling/zavidovo-gap-guard.js');
const guard=JSON.parse(process.argv[1]);
const results=Array.from({length: Number(process.argv[2])},(_,i)=>writerStopped(guard,i+1));
process.stdout.write(JSON.stringify(results));
"""


def probe(mode):
    # Linux uses record boundaries. Darwin can only exercise the stream variant in this test.
    kind = socket.SOCK_SEQPACKET if sys.platform == 'linux' else socket.SOCK_STREAM
    server, child = socket.socketpair(socket.AF_UNIX, kind)
    with server, child:
        server.settimeout(4)
        child.setsockopt(socket.SOL_SOCKET, socket.SO_RCVTIMEO, struct.pack('ll', 1, 500000))
        st = os.fstat(child.fileno())
        guard = dict(parent=os.getpid(), device=str(st.st_dev), inode=str(st.st_ino))
        if mode in guard:
            guard[mode] = 'different'
        count = 5 if mode == 'success' else 2 if mode == 'replay' else 1
        with subprocess.Popen(['node', '-e', CHILD, json.dumps(guard), str(count)], stdin=child,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=ROOT,
                              env={'PATH': os.environ['PATH']}) as proc:
            child.close()
            previous = None
            if mode not in guard:
                for _ in range(count):
                    request = server.recv(33)
                    assert len(request) == 32 and request[0] == _+1 and request != previous
                    if mode == 'eof':
                        server.close()
                    elif mode == 'timeout':
                        pass
                    elif mode == 'short':
                        server.sendall(request[:8])
                    elif mode == 'long':
                        server.sendall(request + b'x')
                    elif mode == 'replay' and previous:
                        server.sendall(previous)
                    else:
                        server.sendall(request)
                    previous = request
            output, error = proc.communicate(timeout=5)
            assert not proc.returncode and not error
            expected = [True]*5 if mode == 'success' else [True, False] if mode == 'replay' else [False]
            assert json.loads(output) == expected, mode


if __name__ == '__main__':
    for scenario in ['success', 'parent', 'device', 'inode', 'eof', 'timeout', 'short', 'long', 'replay']:
        probe(scenario)
    print('Writer guard passed 9 offline checks')
