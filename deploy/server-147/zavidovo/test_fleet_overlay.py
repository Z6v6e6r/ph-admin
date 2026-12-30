import unittest

import fleet_overlay as fleet


class InventoryTest(unittest.TestCase):
    def test_inventory(self):
        files = [{'path': name, 'sha256': 'a'*64} for name in sorted(fleet.REQUIRED)]
        fleet.validate_files(files)
        for rejected in ([], [f for f in files if 'mirror-journal' not in f['path']], files*2,
                         files+[{'path': 'dist/../untrusted', 'sha256': 'a'*64}],
                         files+[{'path': '/dist/untrusted', 'sha256': 'a'*64}],
                         files+[{'path': 'piter.cjs', 'sha256': 'a'*64}]):
            with self.assertRaises(ValueError):
                fleet.validate_files(rejected)

    def test_unexpected_host(self):
        for source in ('missing', 'old old'):
            with self.assertRaises(ValueError):
                fleet.once(source, 'old', 'new')
