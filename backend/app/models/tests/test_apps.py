import pytest
from app.models.apps import (
    get_app_configs,
    get_offered_app_configs,
    get_offered_app_configs_for_scene,
    get_local_frame_apps,
    get_one_app_sources,
    get_apps_from_scenes,
    get_scene_app_id,
    get_scene_apps_from_scenes,
)

@pytest.mark.asyncio
async def test_get_app_configs():
    configs = get_app_configs()
    assert isinstance(configs, dict)
    assert "logic/ifElse" in configs
    assert "render/text" in configs
    assert "repo/apps/logic/jsLogic" not in configs
    assert "repo/apps/text/jsText" not in configs

def test_a_deprecated_app_is_known_and_not_offered():
    keyword = "data/chromiumScreenshot"
    assert get_app_configs()[keyword]["deprecated"] is True
    offered = get_offered_app_configs()
    assert keyword not in offered
    assert set(get_app_configs()) - set(offered) == {keyword}


def test_a_scene_being_edited_keeps_the_deprecated_app_it_has():
    keyword = "data/chromiumScreenshot"
    scene = {"nodes": [{"id": "a", "type": "app", "data": {"keyword": keyword}}, {"id": "b", "type": "event"}]}
    assert keyword in get_offered_app_configs_for_scene(scene)
    assert keyword not in get_offered_app_configs_for_scene({"nodes": []})
    assert keyword not in get_offered_app_configs_for_scene({})


@pytest.mark.asyncio
async def test_get_local_frame_apps():
    apps = get_local_frame_apps()
    # An app that is its config.json alone is one too.
    assert "data/downloadImage" in apps
    assert "config.json" in get_one_app_sources("data/downloadImage")
    assert len(apps) > 0

@pytest.mark.asyncio
async def test_get_one_app_sources():
    sources = get_one_app_sources("render/text")
    assert "app.nim" in sources
    assert "config.json" in sources

@pytest.mark.asyncio
async def test_get_one_app_sources_excludes_frontend_js_templates():
    sources = get_one_app_sources("repo/apps/text/jsText")
    assert sources == {}

@pytest.mark.asyncio
async def test_get_apps_from_scenes():
    scenes = [
        {
            "nodes": [
                {
                    "id": "node1",
                    "type": "app",
                    "data": {"sources": {"app.nim": "nim code"}}
                },
                {
                    "id": "node-js",
                    "type": "app",
                    "data": {"sources": {"app.ts": "export function get() { return 'ok' }"}}
                },
                {
                    "id": "node2",
                    "type": "some_other_type"
                }
            ]
        }
    ]
    apps = get_apps_from_scenes(scenes)
    assert len(apps) == 1
    assert "node1" in apps
    assert "node-js" not in apps


@pytest.mark.asyncio
async def test_get_scene_apps_from_scenes():
    sources = {"config.json": '{"name":"Scene Nim"}', "app.nim": "nim code"}
    scenes = [{"apps": {"nimText": {"origin": "repo/apps/examples/nimText", "sources": sources}}, "nodes": []}]
    apps = get_scene_apps_from_scenes(scenes)
    assert apps[get_scene_app_id("nimText", sources)] == sources


@pytest.mark.asyncio
async def test_get_scene_apps_from_scenes_skips_js_sources():
    sources = {"config.json": '{"name":"Scene JS"}', "app.ts": "export function get(): string { return 'ok' }"}
    scenes = [{"apps": {"jsText": {"origin": "repo/apps/text/jsText", "sources": sources}}, "nodes": []}]
    apps = get_scene_apps_from_scenes(scenes)
    assert apps == {}


@pytest.mark.asyncio
async def test_get_scene_apps_from_scenes_keeps_same_keyword_sources_separate():
    first_sources = {"config.json": '{"name":"Scene Nim"}', "app.nim": "one"}
    second_sources = {"config.json": '{"name":"Scene Nim"}', "app.nim": "two"}
    scenes = [
        {"apps": {"nimText": {"origin": "repo/apps/examples/nimText", "sources": first_sources}}, "nodes": []},
        {"apps": {"nimText": {"origin": "repo/apps/examples/nimText", "sources": second_sources}}, "nodes": []},
    ]

    apps = get_scene_apps_from_scenes(scenes)

    assert len(apps) == 2
    assert apps[get_scene_app_id("nimText", first_sources)] == first_sources
    assert apps[get_scene_app_id("nimText", second_sources)] == second_sources
