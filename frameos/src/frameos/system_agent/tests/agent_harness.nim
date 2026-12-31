## What the two-process tests of the system agent share. A test binary is
## its own agent (`setSystemAgentCommandForTest`), so a case tells the agent
## what to do through a file both read: an agent is started whenever the
## link sees fit, and an environment variable changed between two starts is
## a race with a thread.
import std/[json, monotimes, os, posix, strutils, times]
import ../../channels
import ../../types

const FlagFileEnv = "FRAMEOS_SYSTEM_AGENT_TEST_FLAGS"

proc useFlags*() =
  ## The engine's side, once, before the first agent is started.
  putEnv(FlagFileEnv, getTempDir() / ("frameos-system-agent-test-" & $getCurrentProcessId() & ".flags"))

proc setFlags*(flags: openArray[(string, string)] = []) =
  ## The engine's side: what the agent's steps do from now on. Replaced whole
  ## and by a rename, so a step never reads half of it.
  let path = getEnv(FlagFileEnv)
  var text = ""
  for (name, value) in flags:
    text.add(name & "=" & value & "\n")
  writeFile(path & ".next", text)
  moveFile(path & ".next", path)

proc dropFlags*() =
  removeFile(getEnv(FlagFileEnv))

proc flag*(name: string): string =
  ## The agent's side, when a step runs.
  let path = getEnv(FlagFileEnv)
  if path.len == 0 or not fileExists(path):
    return ""
  for line in readFile(path).splitLines():
    if line.startsWith(name & "="):
      return line[name.len + 1 .. ^1]

proc eventually*(what: proc(): bool, ms = 30_000): bool =
  let stop = getMonoTime() + initDuration(milliseconds = ms)
  while getMonoTime() < stop:
    if what():
      return true
    sleep(5)
  what()

proc alive*(pid: int): bool =
  posix.kill(Pid(pid), 0) == 0

var
  logged*: seq[SerializedLog]     ## since the case began (`newCase`)
  everLogged*: seq[SerializedLog] ## since the process did

proc drainLogs*() =
  ## Every line this process logged, the agent's relayed ones among them.
  while true:
    let (got, line) = logChannel.tryRecv()
    if not got:
      break
    logged.add(line)
    everLogged.add(line)
  # The same lines again, for a page that streams them: not kept twice.
  while logBroadcastChannel.tryRecv()[0]:
    discard

proc newCase*() =
  ## What an earlier case logged is not this one's.
  drainLogs()
  logged = @[]

proc sawLog*(event: string): bool =
  drainLogs()
  for line in logged:
    if line.event == event:
      return true

proc loggedEvents*(prefix: string): seq[string] =
  drainLogs()
  for line in logged:
    if line.event.startsWith(prefix):
      result.add(line.event)

proc logField*(event, key: string): JsonNode =
  ## `key` of the last line logged as `event`, nil without one.
  drainLogs()
  for line in logged:
    if line.event == event:
      result = parseJson(line.line){key}
