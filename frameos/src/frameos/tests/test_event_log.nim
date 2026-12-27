import std/[json, strutils]
import ../event_log

# What the frame log says of a scene's `secret` fields: their names, never
# their values (event_log.nim).

block a_secret_field_is_redacted:
  let payload = %*{"sceneId": "remote", "state": {"address": "http://homey.local", "apiKey": "k-123", "pin": 4711}}
  let line = withEventPayload(%*{"event": "event:setSceneState"}, "setSceneState", payload, ["apiKey", "pin"])
  doAssert line["payload"] == %*{"sceneId": "remote", "state": {"address": "http://homey.local",
    "apiKey": RedactedValue, "pin": RedactedValue}}
  doAssert payload["state"]["apiKey"].getStr() == "k-123", "the scene still gets the value"
  doAssert payload["state"]["pin"].getInt() == 4711

block a_cleared_secret_says_so:
  let line = withEventPayload(%*{}, "setSceneState", %*{"state": {"apiKey": ""}}, ["apiKey"])
  doAssert line["payload"]["state"]["apiKey"].getStr() == ""

block uploaded_scenes_declare_their_own:
  # No host knows a scene that is just arriving: its JSON says what is secret.
  # The scenes are logged by id and name: a key in a node's config is marked
  # secret nowhere in them.
  let payload = %*{
    "scenes": [{"id": "a", "name": "A", "fields": [
      {"name": "token", "type": "string", "secret": true, "value": "t-default"},
      {"name": "city", "type": "string", "value": "Oslo"}],
      "nodes": [{"id": "1", "data": {"keyword": "data/haSensor", "config": {"accessToken": "t-node"}}}]}, 7],
    "source": "cloud", "sceneId": "a",
    "state": {"token": "t-typed", "city": "Bergen"}}
  let before = $payload
  let logged = withEventPayload(%*{}, "uploadScenes", payload)["payload"]
  doAssert logged == %*{"scenes": [{"id": "a", "name": "A"}, {}], "source": "cloud", "sceneId": "a",
    "state": {"token": RedactedValue, "city": "Bergen"}}, $logged
  doAssert $payload == before

block the_state_of_a_scene_nobody_knows:
  let payload = %*{"sceneId": "b", "state": {"apiKey": "k-123", "nested": {"pin": 4711}, "cleared": ""}}
  let before = $payload
  let logged = withEventPayload(%*{}, "setCurrentScene", payload, unknownScene = true)["payload"]
  doAssert logged == %*{"sceneId": "b",
    "state": {"apiKey": RedactedValue, "nested": RedactedValue, "cleared": ""}}, $logged
  doAssert $payload == before
  doAssert loggedPayload(%*{"sceneId": "b"}, unknownScene = true) == %*{"sceneId": "b"}
  doAssert loggedPayload(nil, unknownScene = true).kind == JNull

block nothing_secret_is_not_copied:
  let payload = %*{"state": {"city": "Oslo"}, "list": [1, 2]}
  let logged = withEventPayload(%*{}, "setSceneState", payload, ["apiKey"])["payload"]
  doAssert cast[pointer](logged) == cast[pointer](payload)

echo "test_event_log: ok"
