"""The scores (framebench/scoring.py): what a category is made of.
Run: python3 -m pytest tools/frame-bench/test_scoring.py"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from framebench import scoring  # noqa: E402

BOARD = 'seeed_reterminal_e1003/EPD_10in3/esp32-s3/psram8m/flash32m'
# The E1003 on 2026.12.8, and on main the night its raster scene never went on.
WHOLE = {'bench.cpu.int_ms': 520, 'bench.cpu.float_ms': 890, 'bench.cpu.json_ms': 860, 'bench.cpu.str_ms': 300,
         'bench.raster.net_ms': 5577, 'bench.ui.net_ms': 1, 'bench.image.render_ms': 4352,
         'bench.switch_ms': 4100, 'resp.boot.first_render_ms': 9000}


def results(tmp_path, builds):
    """A results folder (the checkout's `data/`) with one full run a build:
    {build: {metric: value}}."""
    data = tmp_path
    (data / 'boards.jsonl').write_text(json.dumps({'board_id': BOARD, 'name': 'reTerminal E1003', 'panel_mpx': 2.626,
                                                   'panel_colors': 'grey16', 'panel_kind': 'epaper'}) + '\n')
    runs, metrics = [], []
    for i, (build, values) in enumerate(builds.items()):
        run = {'rig': 'devbox', 'run_id': f'2026122{i}-000000', 'board_id': BOARD, 'device': 'usb', 'build': build,
               'mode': 'full', 'channel': 'main'}
        runs.append(run)
        metrics += [{'rig': 'devbox', 'run_id': run['run_id'], 'board_id': BOARD, 'device': 'usb', 'metric': m, 'value': v}
                    for m, v in values.items()]
    (data / 'runs.jsonl').write_text(''.join(json.dumps(r) + '\n' for r in runs))
    (data / 'metrics.jsonl').write_text(''.join(json.dumps(m) + '\n' for m in metrics))
    return str(tmp_path)


def test_a_category_without_a_metric_every_board_has_is_not_scored(tmp_path):
    no_raster = {m: v for m, v in WHOLE.items() if m != 'bench.raster.net_ms'}
    rows = {r['build']: r for r in scoring.scores(results(tmp_path, {'2026.12.8': WHOLE, 'main': no_raster}))}
    whole, cut = rows['2026.12.8'], rows['main']
    assert whole['unscored'] == {} and 'frameos' in whole['categories']
    assert whole['categories']['graphics']['metrics'] == 2
    # Its UI benchmark alone was 20000, and the FrameOS score a quarter up.
    assert 'graphics' not in cut['categories'] and cut['unscored'] == {'graphics': ['bench.raster.net_ms']}
    assert 'frameos' not in cut['categories']
    # The categories that have all of theirs are scored as before.
    for cat in ('cpu', 'image', 'responsiveness'):
        assert cut['categories'][cat] == whole['categories'][cat]


def test_a_metric_only_some_boards_have_may_be_missing(tmp_path):
    # No animation (e-paper), no tap (the scene took none), no pack time: the
    # categories are what the board has, as they always were.
    row = scoring.scores(results(tmp_path, {'2026.12.8': WHOLE}))[0]
    assert row['unscored'] == {}
    assert {c: row['categories'][c]['metrics'] for c in ('cpu', 'graphics', 'image', 'responsiveness')} == \
        {'cpu': 4, 'graphics': 2, 'image': 1, 'responsiveness': 2}


def test_every_scored_metric_of_every_board_is_a_scored_metric():
    scored = {m for metrics in scoring.CATEGORIES.values() for m, _, _ in metrics}
    assert scoring.EVERY_BOARD <= scored
