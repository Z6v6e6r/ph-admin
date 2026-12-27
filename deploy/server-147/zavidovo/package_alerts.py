"""Build the immutable local package. Recipient and token are never package inputs."""
import hashlib
import sys
from pathlib import Path


def build(dest):
    dest.mkdir(mode=0o700)
    src = Path(__file__).parent
    pins = {}
    for name in ('source_guard', 'alerts'):
        raw = (src / (name + '.py')).read_bytes()
        pins[name] = hashlib.sha256(raw).hexdigest()
        (dest / (name + '.py')).write_bytes(raw)
    runner = (src / 'alert_runner.py').read_text()
    if runner.count('PINS = {}') != 1:
        raise ValueError('unexpected launcher')
    (dest / 'alert_runner.py').write_text(runner.replace('PINS = {}', 'PINS = ' + repr(pins)))
    unit = 'phab-zavidovo-alerts.service'
    (dest / unit).write_bytes((src / unit).read_bytes())
    for file in sorted(dest.iterdir()):
        print(hashlib.sha256(file.read_bytes()).hexdigest(), file.name)


if __name__ == '__main__':
    build(Path(sys.argv[1]))
