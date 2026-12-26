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
  let payload = %*{
    "scenes": [{"id": "a", "fields": [
      {"name": "token", "type": "string", "secret": true, "value": "t-default"},
      {"name": "city", "type": "string", "value": "Oslo"}]}],
    "state": {"token": "t-typed", "city": "Bergen"}}
  let logged = withEventPayload(%*{}, "uploadScenes", payload)["payload"]
  doAssert "t-default" notin $logged and "t-typed" notin $logged
  doAssert logged["scenes"][0]["fields"][1]["value"].getStr() == "Oslo"
  doAssert logged["state"]["city"].getStr() == "Bergen"
  doAssert payload["scenes"][0]["fields"][0]["value"].getStr() == "t-default"
  doAssert payload["state"]["token"].getStr() == "t-typed"

block nothing_secret_is_not_copied:
  let payload = %*{"state": {"city": "Oslo"}, "list": [1, 2]}
  let logged = withEventPayload(%*{}, "setSceneState", payload, ["apiKey"])["payload"]
  doAssert cast[pointer](logged) == cast[pointer](payload)

echo "test_event_log: ok"
