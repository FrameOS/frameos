import pytest

from app.utils.url_path import path_segment, path_segments


def test_an_id_stays_one_segment():
    assert path_segment("a1b2-c3") == "a1b2-c3"
    assert path_segment("../x?y#z") == "..%2Fx%3Fy%23z"
    assert path_segments("system/index") == "system/index"
    assert path_segments("a b/c?d") == "a%20b/c%3Fd"


@pytest.mark.parametrize("value", ["", ".", ".."])
def test_a_dot_segment_is_no_id(value):
    with pytest.raises(ValueError):
        path_segment(value)
    with pytest.raises(ValueError):
        path_segments(f"system/{value}")
