"""Synthetic #395 packages only. No mounts or live services required."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import priority_readonly_overlay as overlay
from priority_readonly_overlay import NEW, OLD, SCRIPT, UNIT, compose, digest


class MirrorReadOnlyTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.files = {name: name.encode() for name in overlay.PINS if name not in (UNIT, SCRIPT)}
        mounts = ''.join(f'BindReadOnlyPaths={OLD}/{name}:/test/{name}\n' for name in self.files)
        self.files[UNIT] = (
            '[Service]\nUser=phabsched\nProtectSystem=strict\nReadWritePaths=/state\n'
            f'ExecStart=!/usr/bin/python3 -I -B {OLD}/{SCRIPT}\n{mounts}'
        ).encode()
        self.files[SCRIPT] = f"entry = '{OLD}/mirror.cjs'\n".encode()
        for name, data in self.files.items():
            (self.root / name).write_bytes(data)
        pins = {name: digest(raw) for name, raw in self.files.items()}
        replacement = patch.object(overlay, 'PINS', pins)
        replacement.start()
        self.addCleanup(replacement.stop)

    def test_only_unit_and_package_root_change(self):
        result = compose(self.root)
        self.assertEqual(result.keys(), self.files.keys())
        self.assertEqual(result[UNIT].count(b'ReadOnlyPaths=/run\n'), 1)
        for name, original in self.files.items():
            expected = original.replace(OLD.encode(), NEW.encode()) if name in (UNIT, SCRIPT) else original
            if name == UNIT:
                expected = expected.replace(b'ProtectSystem=strict\n', b'ProtectSystem=strict\nReadOnlyPaths=/run\n')
            self.assertEqual(result[name], expected)
            self.assertEqual((self.root / name).read_bytes(), original)

    def test_reject_drift_in_any_file(self):
        for name, raw in self.files.items():
            with self.subTest(name=name):
                (self.root / name).write_bytes(raw + b' ')
                with self.assertRaises(ValueError):
                    compose(self.root)
                (self.root / name).write_bytes(raw)

    def test_reject_missing_extra_and_linked_files(self):
        script = self.root / SCRIPT
        extra = self.root / 'extra'
        extra.touch()
        with self.assertRaises(ValueError):
            compose(self.root)
        extra.unlink()
        script.unlink()
        with self.assertRaises(ValueError):
            compose(self.root)
        script.symlink_to(self.root / UNIT)
        overlay.PINS[SCRIPT] = overlay.PINS[UNIT]
        with self.assertRaisesRegex(ValueError, 'regular'):
            compose(self.root)

    def test_reject_invalid_layout_even_with_matching_hash(self):
        for old in (b'ProtectSystem=strict', b'ExecStart=', b'BindReadOnlyPaths='):
            with self.subTest(old=old):
                raw = self.files[UNIT].replace(old, b'#broken', 1)
                (self.root / UNIT).write_bytes(raw)
                overlay.PINS[UNIT] = digest(raw)
                with self.assertRaises(ValueError):
                    compose(self.root)


if __name__ == '__main__':
    unittest.main()
