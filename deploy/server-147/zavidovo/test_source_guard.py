"""Offline donor and isolated package checks. No systemd or credential access."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import source_guard as guard


class GuardTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        mock = patch.object(guard, 'trusted', side_effect=lambda path, directory=False: path)
        mock.start()
        self.addCleanup(mock.stop)

    def test_release_rotation_and_corruption(self):
        for commit in ('a' * 40, 'b' * 40):
            directory = self.root / ('ph-admin-backend-' + commit)
            (directory / 'dist').mkdir(parents=True)
            entries = []
            for name in ('dist/main.js', 'dist/app.module.js', 'package.json'):
                data = name.encode()
                (directory / name).write_bytes(data)
                entries.append(dict(path=name, sha256=hashlib.sha256(data).hexdigest()))
            manifest = dict(schema='PHAB_CUP_RUNTIME_RELEASE_V1', repository='Z6v6e6r/ph-admin',
                            configurationIncluded=False, sourceCommit=commit, files=entries)
            path = directory / 'runtime-manifest.json'
            path.write_text(json.dumps(manifest))
            guard.validate_manifest(directory)
            for change in (dict(sourceCommit='c' * 40), dict(configurationIncluded=True),
                           dict(repository='other'), dict(schema='unknown')):
                path.write_text(json.dumps({**manifest, **change}))
                with self.assertRaises(RuntimeError):
                    guard.validate_manifest(directory)
            path.write_text(json.dumps(manifest))
            (directory / 'dist/main.js').write_bytes(b'changed')
            with self.assertRaises(RuntimeError):
                guard.validate_manifest(directory)


class PathTest(unittest.TestCase):
    def test_untrusted_or_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / 'entry'
            file.touch()
            file.chmod(0o666)
            link = Path(tmp) / 'link'
            link.symlink_to(file)
            for path in (file, link):
                with self.assertRaises(RuntimeError):
                    guard.trusted(path)


if __name__ == '__main__':
    unittest.main()
