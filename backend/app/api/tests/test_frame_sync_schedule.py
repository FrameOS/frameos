"""The schedule's switches through the device sync: the admin-API push
carries them (the runtime's scheduler keeps what is off from firing), and a
switch that is on compares equal to none."""
from app.api import frame_sync

ON = {'id': 'a', 'minute': 0, 'hour': 7, 'weekday': 0, 'event': 'render'}
OFF = {'id': 'b', 'minute': 0, 'hour': 8, 'weekday': 0, 'event': 'render', 'disabled': True}


def test_a_schedule_turned_off_is_pushed_off():
    # The switch used to be dropped here, so a backend's push sent every
    # entry of a schedule turned off and the frame went on firing them.
    value = frame_sync._sync_frame_value('schedule', {'disabled': True, 'events': [ON, OFF]})
    assert value == {'disabled': True, 'events': [ON, OFF]}


def test_an_entry_turned_off_keeps_its_switch():
    value = frame_sync._sync_frame_value('schedule', {'events': [ON, OFF]})
    assert value == {'events': [ON, OFF]}


def test_a_switch_that_is_on_is_no_change():
    written = {'disabled': False, 'events': [{**ON, 'disabled': False}]}
    assert frame_sync._sync_frame_value('schedule', written) == {'events': [ON]}
    assert frame_sync._sync_values_equal(
        frame_sync._sync_frame_value('schedule', written),
        frame_sync._sync_frame_value('schedule', {'events': [ON]}),
    )


def test_no_entries_is_still_the_off_form():
    assert frame_sync._sync_frame_value('schedule', {'disabled': True, 'events': []}) is None
    assert frame_sync._sync_frame_push_off_value('schedule', None) == {'events': []}
