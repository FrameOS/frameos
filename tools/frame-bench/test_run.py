"""A run's frames are threads that share its results (bench.py `run_frame`, `save_partial`)."""
import json
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import bench  # noqa: E402


class Ctx:
    def __init__(self, out_dir):
        self.out_dir = str(out_dir)


def frame(name):
    return {'name': name, 'module': name, 'kind': 'local', 'port': f'/dev/{name}', 'api_key': 'secret'}


def test_frames_in_parallel_all_finish(tmp_path, monkeypatch):
    """Eight frames, each writing the run so far after each of its suites while
    the others add theirs: a `dictionary changed size during iteration` out of
    that write ended a frame's thread, and its other suites never ran."""
    names = [f's{i}' for i in range(12)]

    def suite(ctx, fr):
        return {'rows': {str(i): [i, i + 1] for i in range(60)}, 'issues': []}

    monkeypatch.setattr(bench, 'SUITES', {n: suite for n in names})
    was = sys.getswitchinterval()
    sys.setswitchinterval(1e-5)  # threads change places inside a write, as on a busy host
    try:
        results = []
        threads = [threading.Thread(target=bench.run_frame, args=(Ctx(tmp_path), frame(f'f{i}'), names, results))
                   for i in range(8)]
        for th in threads:
            th.start()
        for th in threads:
            th.join()
    finally:
        sys.setswitchinterval(was)
    assert sorted(r['name'] for r in results) == [f'f{i}' for i in range(8)]
    for r in results:
        assert list(r['suites']) == names
        assert 'api_key' not in r
    saved = json.loads((tmp_path / 'run.partial.json').read_text())
    assert len(saved['frames']) == 8
    assert not list(tmp_path.glob('*.tmp'))


def test_a_save_under_way_waits_for_a_frame_being_changed(tmp_path):
    """What the lock is for: the file is whole whatever another thread is at."""
    results = [{'name': 'a', 'suites': {}}]
    stop = threading.Event()

    def churn():
        n = 0
        while not stop.is_set():
            with bench._RESULTS:
                results[0]['suites'][f's{n % 64}'] = {'issues': [], 'n': n}
                results[0]['suites'].pop(f's{(n + 32) % 64}', None)
            n += 1
            time.sleep(0)

    th = threading.Thread(target=churn)
    th.start()
    try:
        for _ in range(40):
            bench.save_partial(str(tmp_path), results)
            assert json.loads((tmp_path / 'run.partial.json').read_text())['frames'][0]['name'] == 'a'
    finally:
        stop.set()
        th.join()


def test_a_write_that_cannot_be_made_ends_nothing(tmp_path, capsys):
    bench.save_partial(str(tmp_path / 'no' / 'such' / 'folder'), [{'name': 'a', 'suites': {}}])
    assert 'run.partial.json not written' in capsys.readouterr().out


def test_a_run_that_ends_early_says_what_it_left(tmp_path, monkeypatch):
    """A failure that is not a suite's own (the booking moved on, the board's
    wake) is an issue naming the suites that did not run, never a shorter run
    that reads as a clean one."""
    monkeypatch.setattr(bench, 'SUITES', {n: (lambda ctx, fr: {'issues': []}) for n in ('status', 'scenes', 'soak')})
    calls = []

    def keep():
        calls.append(1)
        if len(calls) == 2:
            raise OSError('BOOKINGS.md: locked')

    results = []
    bench.run_frame(Ctx(tmp_path), frame('f'), ['status', 'scenes', 'soak'], results, keep=keep)
    suites = results[0]['suites']
    assert suites['status'] == {'issues': [], 'seconds': suites['status']['seconds']}
    issue, = suites['scenes']['issues']
    assert issue['severity'] == 'fail' and issue['kind'] == 'bench_error'
    assert 'not run: scenes, soak' in issue['detail'] and 'BOOKINGS.md: locked' in issue['detail']
    assert 'soak' not in suites
    saved = json.loads((tmp_path / 'run.partial.json').read_text())
    assert saved['frames'][0]['suites']['scenes']['issues'][0]['kind'] == 'bench_error'


def test_a_suite_that_raises_is_its_own_issue_and_the_next_one_runs(tmp_path, monkeypatch):
    def broken(ctx, fr):
        raise ValueError('no such scene')

    monkeypatch.setattr(bench, 'SUITES', {'status': broken, 'scenes': lambda ctx, fr: {'issues': []}})
    results = []
    bench.run_frame(Ctx(tmp_path), frame('f'), ['status', 'scenes'], results)
    suites = results[0]['suites']
    assert suites['status']['issues'][0]['where'] == 'status'
    assert suites['scenes']['issues'] == []


def test_a_frames_run_closes_with_what_its_console_lost(tmp_path, monkeypatch):
    """The count for every serial console, and the note when lines came broken."""
    import types
    broken = '{"event":"power","usbPower"::false}'
    lossy = types.SimpleNamespace(events=5192, broken_count=26, broken=[(0.0, broken)] * 20)
    clean = types.SimpleNamespace(events=4000, broken_count=0, broken=[])
    journal = types.SimpleNamespace(history=[])  # a Pi: its lines are counted nowhere
    cons = {'/dev/lossy': lossy, '/dev/clean': clean, '/dev/pi': journal}

    class WithConsoles(Ctx):
        def console(self, fr):
            return cons[fr['port']]

    monkeypatch.setattr(bench, 'SUITES', {'status': lambda ctx, fr: {'issues': []}})
    results = []
    for name in ('lossy', 'clean', 'pi'):
        bench.run_frame(WithConsoles(tmp_path), frame(name), ['status'], results)
    by = {r['name']: r['suites'] for r in results}
    assert list(by['lossy']) == ['status', 'console']
    assert (by['lossy']['console']['event_lines'], by['lossy']['console']['broken']) == (5192, 26)
    assert [(i['severity'], i['kind']) for i in by['lossy']['console']['issues']] == [('note', 'console_loss')]
    assert by['clean']['console']['issues'] == [] and by['clean']['console']['broken'] == 0
    assert list(by['pi']) == ['status']
    saved = {f['name']: f for f in json.loads((tmp_path / 'run.partial.json').read_text())['frames']}
    assert saved['lossy']['suites']['console']['broken'] == 26


def test_a_run_of_a_few_suites_still_asks_the_board_what_it_is():
    assert bench.suites_for('desktop,code', 'local') == ['status', 'desktop', 'code']
    assert bench.suites_for('reboot,status', 'local') == ['reboot', 'status']
    assert bench.suites_for('thin', 'pico') == ['thin']
    assert bench.suites_for('default', 'local') == bench.DEFAULT['local']
