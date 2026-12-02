#!/usr/bin/env python3
"""Offline tests of framebench/remote_usb.py (no host, no tunnel, no board)."""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from framebench import inventory, remote_usb  # noqa: E402


class RemoteUsbTest(unittest.TestCase):
    def test_parse(self):
        self.assertEqual(remote_usb.parse('usb:flasher-one:4'), ('flasher-one', 4))
        self.assertEqual(remote_usb.parse('usb:10.4.0.18:14'), ('10.4.0.18', 14))
        for bad in ('usb:flasher-one', 'usb::3', 'usb:h:0', 'usb:h:100', 'usb:h:x', '/dev/ttyUSB0'):
            with self.assertRaises(ValueError, msg=bad):
                remote_usb.parse(bad)
        self.assertTrue(remote_usb.is_remote_port('usb:h:1'))
        self.assertFalse(remote_usb.is_remote_port('/dev/ttyACM0'))
        self.assertFalse(remote_usb.is_remote_port('ssh:root@pi'))

    def test_ports_and_devices(self):
        self.assertEqual(remote_usb.device('usb:flasher-one:12'), '/dev/flasher/port12')

    def test_forwards_are_the_tunnel_hosts(self):
        """What `ssh -G flasher-one-tunnel` says of the managed forwards."""
        said = ('user flasher\nlocalforward [127.0.0.1]:41001 [127.0.0.1]:4001\n'
                'localforward [127.0.0.1]:41014 [127.0.0.1]:4014\n')
        remote_usb.forwards.cache_clear()
        try:
            with mock.patch('subprocess.run', return_value=mock.Mock(returncode=0, stdout=said)) as run:
                self.assertEqual(remote_usb.local_port('flasher-one', 14), 41014)
                self.assertEqual(remote_usb.local_port('flasher-one', 1), 41001)
                with self.assertRaises(OSError):
                    remote_usb.local_port('flasher-one', 13)
                self.assertEqual(run.call_args[0][0], ['ssh', '-G', 'flasher-one-tunnel'])
                self.assertEqual(run.call_count, 1)
        finally:
            remote_usb.forwards.cache_clear()

    def test_hosts_from_env(self):
        with mock.patch.dict(os.environ, {'FRAMEOS_BENCH_USB_HOSTS': 'a, b,'}):
            self.assertEqual(remote_usb.hosts(), ['a', 'b'])
        with mock.patch.dict(os.environ, {'FRAMEOS_BENCH_USB_HOSTS': ''}):
            self.assertEqual(remote_usb.hosts(), [])

    def test_url_needs_the_forward_listening(self):
        with mock.patch.object(remote_usb, 'local_port', return_value=41003), \
                mock.patch.object(remote_usb, '_listening', return_value=True):
            self.assertEqual(remote_usb.url('usb:flasher-one:3'), 'rfc2217://127.0.0.1:41003?timeout=5')
        with mock.patch.object(remote_usb, 'local_port', return_value=41003), \
                mock.patch.object(remote_usb, '_listening', return_value=False):
            with self.assertRaisesRegex(OSError, 'flasher-tunnel@flasher-one'):
                remote_usb.url('usb:flasher-one:3')

    def test_open_never_sets_the_lines(self):
        """pyserial's RFC2217 open would send DTR on, then RTS on: one at a
        time is what resets a CH340 board."""
        sent = []

        class FakeSerial:
            def open(self):
                self._update_dtr_state()
                self._update_rts_state()

            def _update_dtr_state(self):
                sent.append('dtr')

            def _update_rts_state(self):
                sent.append('rts')

        fake = FakeSerial()
        with mock.patch.object(remote_usb, 'url', return_value='rfc2217://127.0.0.1:41001'), \
                mock.patch('serial.serial_for_url', return_value=fake):
            got = remote_usb.open_serial('usb:flasher-one:1', 115200, 0.1)
        self.assertIs(got, fake)
        self.assertEqual(sent, [])
        self.assertEqual((fake.baudrate, fake.timeout), (115200, 0.1))

    def test_busy(self):
        out = mock.Mock(returncode=0, stdout='3 client\n7 process\n', stderr='')
        with mock.patch.object(remote_usb, 'ssh', return_value=out):
            self.assertEqual(remote_usb.busy('usb:h:3'), 'client')
            self.assertEqual(remote_usb.busy('usb:h:7'), 'process')
            self.assertIsNone(remote_usb.busy('usb:h:13'))
            self.assertTrue(inventory.port_busy('usb:h:3'))
            self.assertFalse(inventory.port_busy('usb:h:4'))

    def test_list_ports(self):
        out = mock.Mock(returncode=0, stdout='port1\nport10\nport2\nREADME\n', stderr='')
        with mock.patch.object(remote_usb, 'ssh', return_value=out):
            self.assertEqual(remote_usb.list_ports('h'), ['usb:h:1', 'usb:h:2', 'usb:h:10'])

    def test_flash_refuses_an_unknown_table(self):
        with self.assertRaises(ValueError):
            remote_usb.flash('usb:h:1', __file__, '4mb')


if __name__ == '__main__':
    unittest.main()
