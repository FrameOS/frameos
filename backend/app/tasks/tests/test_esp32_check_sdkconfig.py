"""tools/check_sdkconfig.py: a build's sdkconfig has every setting asked for."""

import importlib.util
import json
from pathlib import Path

ESP32 = Path(__file__).resolve().parents[4] / "embedded" / "esp32"


def load_tool():
    spec = importlib.util.spec_from_file_location("check_sdkconfig", ESP32 / "tools" / "check_sdkconfig.py")
    tool = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tool)
    return tool


def check(tmp_path, built, *asked):
    menus = [{"name": None, "children": [{"name": "A"}, {"name": "B", "children": [{"name": "C"}]}, {"name": "TEXT"}]}]
    (tmp_path / "menus.json").write_text(json.dumps(menus))
    (tmp_path / "sdkconfig").write_text(built)
    paths = []
    for number, text in enumerate(asked):
        paths.append(tmp_path / f"asked{number}")
        paths[-1].write_text(text)
    return load_tool().main([str(tmp_path / "sdkconfig"), str(tmp_path / "menus.json"), *map(str, paths)])


def test_settings_as_asked_pass(tmp_path):
    built = 'CONFIG_A=y\n# CONFIG_B is not set\nCONFIG_TEXT="x.pem"\n'
    # An absent setting is off: Kconfig leaves out what its menu hides.
    asked = '# why A\nCONFIG_A=y\n# CONFIG_B is not set\n# CONFIG_C is not set\nCONFIG_TEXT="x.pem"\n'
    assert check(tmp_path, built, asked) == 0


def test_a_later_file_is_the_one_asked(tmp_path):
    assert check(tmp_path, "# CONFIG_A is not set\n", "CONFIG_A=y\n", "CONFIG_A=n\n") == 0
    assert check(tmp_path, "CONFIG_A=y\n", "CONFIG_A=y\n", "# CONFIG_A is not set\n") == 1


def test_a_setting_that_was_dropped_fails(tmp_path, capsys):
    assert check(tmp_path, "# CONFIG_A is not set\n", "CONFIG_A=y\nCONFIG_C=4\n") == 1
    err = capsys.readouterr().err
    assert "CONFIG_A: asked for y, the build has n" in err and "CONFIG_C: asked for 4" in err


def test_a_name_that_is_gone_fails_though_it_asks_for_off(tmp_path, capsys):
    assert check(tmp_path, "", "# CONFIG_GONE is not set\n") == 1
    assert "CONFIG_GONE: ESP-IDF has no such setting" in capsys.readouterr().err


def test_the_s3_build_runs_it_on_what_it_was_given():
    script = (ESP32 / "ci_build_image.sh").read_text()
    call = script.index("tools/check_sdkconfig.py")
    assert script.index("reconfigure build merge-bin") < call
    assert '"${asked_defaults[@]}"' in script[call:]
