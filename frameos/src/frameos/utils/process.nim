import std/[locks, monotimes, os, osproc, posix, streams, strutils, times]

const
  DefaultProcessTerminateTimeoutMs* = 1500
  DefaultProcessKillTimeoutMs* = 500
  ## Every helper below bounds its child unless the caller says otherwise.
  ## A minute covers the slowest routine child (a driver's Python setup, a
  ## gzip of a day's log); apt, chromium and the setup scripts pass their own.
  ## `timeoutMs = -1` still means "wait forever" but has to be asked for.
  DefaultProcessTimeoutMs* = 60_000
  ## Captured stdout is capped too: a chatty child used to be able to grow
  ## the runtime's heap without limit on a 512 MB frame.
  DefaultProcessMaxOutputBytes* = 4 * 1024 * 1024
  DefaultProcessPollMs = 100
  ProcessExitPollMs = 20
  ProcessPipeChunkSize = 8192

type
  ExternalProcessResult* = object
    exitCode*: int
    timedOut*: bool

  PipedProcessResult* = object
    output*: string
    errorOutput*: string
    exitCode*: int
    timedOut*: bool
    outputExceeded*: bool

  ProcessOutputReader* = object
    handle: FileHandle
    # The unterminated line: at most maxLineBytes plus one read.
    buffer: string
    # Complete lines read and not yet handed out.
    lines: seq[string]
    eof*: bool
    maxLineBytes: int
    # The line being assembled already overflowed maxLineBytes: its bytes are
    # dropped up to and including the newline that ends it.
    skippingLine: bool
    # Lines dropped for being longer than maxLineBytes since init.
    overlongLines*: int

# A ProcessOutputReader holds at most one unterminated line: a child that
# writes forever without a newline (a runaway print loop, a binary blob on
# stdout) used to grow the buffer without bound on the reading thread.
const DefaultProcessReaderMaxLineBytes* = 256 * 1024

# Writing to a pipe whose reader died must surface as EPIPE, not kill the
# whole process with SIGPIPE.
posix.signal(SIGPIPE, SIG_IGN)

# osproc creates its pipes without O_CLOEXEC and (on Linux) spawns with a
# plain fork(). Two concurrent spawns from different threads therefore leak
# each other's pipe ends into the children: the children keep them open for
# their whole lifetime, EOFs never arrive, and startProcess itself can block
# forever reading its internal error pipe. Serializing all spawns behind one
# lock closes that window. Nothing else may call startProcess/execCmd*
# directly.
var spawnLock: Lock
initLock(spawnLock)

proc lockSpawns*() {.cdecl, gcsafe.} =
  ## For a spawn in C (the sound's ffmpeg, audio/fos_audio_linux.c): the
  ## same lock, so neither leaks its pipes into the other's child.
  {.cast(gcsafe).}:
    acquire(spawnLock)

proc unlockSpawns*() {.cdecl, gcsafe.} =
  {.cast(gcsafe).}:
    release(spawnLock)

proc closeOnExec(fd: cint) =
  if fd >= 0:
    discard fcntl(fd, F_SETFD, fcntl(fd, F_GETFD) or FD_CLOEXEC)

proc childPipe*(bytes = 0): tuple[readFd, writeFd: cint] =
  ## A pipe for a child to write into besides its stdout (the video's sound,
  ## docs/audio.md "One read"): both ends close-on-exec until a spawn hands
  ## the write end over (`passFd`). `bytes`: what it holds, where the kernel
  ## lets a pipe grow (Linux; best effort). (-1, -1) when there is none.
  var fds: array[2, cint]
  withLock spawnLock:
    if posix.pipe(fds) != 0:
      return (-1.cint, -1.cint)
    closeOnExec(fds[0])
    closeOnExec(fds[1])
  when defined(linux):
    if bytes > 0:
      const F_SETPIPE_SZ = 1031.cint
      discard fcntl(fds[1], F_SETPIPE_SZ, bytes.cint)
  (fds[0], fds[1])

proc startProcessSerialized*(command: string;
                             args: seq[string] = @[];
                             workingDir = "";
                             options: set[ProcessOption] = {poUsePath};
                             passFd: cint = -1): Process =
  ## startProcess under the spawn lock. The parent's ends of the child's
  ## pipes are made close-on-exec before the lock is let go, so no later
  ## child holds them open (a stdin the runtime writes into would never see
  ## its EOF). `passFd` (childPipe's write end) stays open in the child under
  ## its own number, and is closed here once the child has it.
  withLock spawnLock:
    if passFd >= 0:
      discard fcntl(passFd, F_SETFD, fcntl(passFd, F_GETFD) and not FD_CLOEXEC)
    try:
      result = startProcess(command, workingDir = workingDir, args = args, options = options)
      if poParentStreams notin options:
        closeOnExec(cint(result.inputHandle()))
        closeOnExec(cint(result.outputHandle()))
        if poStdErrToStdOut notin options:
          closeOnExec(cint(result.errorHandle()))
    finally:
      if passFd >= 0:
        discard posix.close(passFd)

proc pollExit(p: Process; timeoutMs: int): int =
  ## Waits up to timeoutMs for the process to exit, polling with waitpid(WNOHANG).
  ## Returns -1 if it is still running. Unlike waitForExit(timeout), this never
  ## sends signals and never blocks past the deadline, even for a child stuck
  ## in uninterruptible sleep.
  result = p.peekExitCode()
  if result != -1 or timeoutMs <= 0:
    return
  let deadline = getMonoTime() + initDuration(milliseconds = timeoutMs)
  while true:
    result = p.peekExitCode()
    if result != -1:
      return
    if getMonoTime() >= deadline:
      return -1
    sleep(ProcessExitPollMs)

proc stopProcess*(p: Process;
                  terminateTimeoutMs = DefaultProcessTerminateTimeoutMs;
                  killTimeoutMs = DefaultProcessKillTimeoutMs) =
  if p == nil:
    return
  try:
    if not p.running():
      return
    p.terminate()
    if p.pollExit(terminateTimeoutMs) == -1 and p.running():
      p.kill()
      discard p.pollExit(killTimeoutMs)
  except CatchableError:
    discard

proc waitBounded(p: Process; timeoutMs: int): ExternalProcessResult =
  if timeoutMs < 0:
    return ExternalProcessResult(exitCode: p.waitForExit(), timedOut: false)
  let exitCode = p.pollExit(timeoutMs)
  if exitCode == -1 and p.running():
    p.stopProcess()
    return ExternalProcessResult(exitCode: -1, timedOut: true)
  ExternalProcessResult(exitCode: exitCode, timedOut: false)

proc runProcessWithParentStreams*(command: string;
                                  args: seq[string] = @[];
                                  timeoutMs = DefaultProcessTimeoutMs): ExternalProcessResult =
  ## Use this for child processes whose output is not consumed by FrameOS.
  ## It avoids deadlocks from full stdout/stderr pipes.
  var p = startProcessSerialized(command, args = args, options = {poUsePath, poParentStreams})
  try:
    result = p.waitBounded(timeoutMs)
  finally:
    p.close()

proc runShellWithParentStreams*(command: string;
                                timeoutMs = DefaultProcessTimeoutMs): ExternalProcessResult =
  ## Bounded replacement for osproc.execCmd/execShellCmd: runs `command`
  ## through /bin/sh -c with the parent's stdout/stderr, kills it after
  ## timeoutMs and gives up waiting if it cannot be killed.
  var p = startProcessSerialized("/bin/sh", args = @["-c", command], options = {poParentStreams})
  try:
    result = p.waitBounded(timeoutMs)
  finally:
    p.close()

proc setNonBlocking(handle: FileHandle) =
  let fd = cint(handle)
  let flags = fcntl(fd, F_GETFL, 0)
  if flags != -1:
    discard fcntl(fd, F_SETFL, flags or O_NONBLOCK)

proc closeInput(p: Process, inputClosed: var bool) =
  if inputClosed:
    return
  try:
    p.inputStream().close()
  except CatchableError:
    discard
  inputClosed = true

proc readPipe(handle: FileHandle;
              output: var string;
              eof: var bool;
              maxBytes: int;
              hardLimit: bool): bool =
  var buffer: array[ProcessPipeChunkSize, char]
  while true:
    let bytesRead = posix.read(cint(handle), addr buffer[0], buffer.len)
    if bytesRead > 0:
      let count = bytesRead.int
      if maxBytes <= 0 or output.len + count <= maxBytes:
        let oldLen = output.len
        output.setLen(oldLen + count)
        copyMem(addr output[oldLen], addr buffer[0], count)
      elif hardLimit:
        return false
      else:
        let copyLen = max(0, maxBytes - output.len)
        if copyLen > 0:
          let oldLen = output.len
          output.setLen(oldLen + copyLen)
          copyMem(addr output[oldLen], addr buffer[0], copyLen)
    elif bytesRead == 0:
      eof = true
      return true
    else:
      let err = osLastError().int32
      if err == EAGAIN or err == EWOULDBLOCK or err == EINTR:
        return true
      return false

proc writePipeBytes(handle: FileHandle; input: openArray[uint8]; offset: var int): bool =
  while offset < input.len:
    let count = min(ProcessPipeChunkSize, input.len - offset)
    let bytesWritten = posix.write(cint(handle), unsafeAddr input[offset], count)
    if bytesWritten > 0:
      offset += bytesWritten.int
    else:
      let err = osLastError().int32
      if err == EAGAIN or err == EWOULDBLOCK or err == EINTR:
        return true
      return false
  true

proc writePipe(handle: FileHandle; input: string; offset: var int): bool =
  if input.len == 0:
    return true
  writePipeBytes(handle, input.toOpenArrayByte(0, input.high), offset)

proc waitForPipedExit(p: Process): int =
  result = p.pollExit(DefaultProcessPollMs)
  if result == -1 and p.running():
    p.stopProcess()
    result = -1

proc runProcessPiped*(command: string;
                      args: seq[string] = @[];
                      input = "";
                      timeoutMs = DefaultProcessTimeoutMs;
                      maxOutputBytes = DefaultProcessMaxOutputBytes;
                      maxErrorBytes = 4096): PipedProcessResult =
  ## Runs a child process without blocking on stdin/stdout/stderr pipe ordering.
  ## stdout is captured and bounded (`maxOutputBytes <= 0` lifts the cap);
  ## stderr is drained and lightly captured. Deadlines are monotonic: setup
  ## steps the wall clock (NTP after the hotspot, the timezone link) while
  ## children are running, and an epoch-based deadline jumped with it.
  var p = startProcessSerialized(command, args = args, options = {poUsePath})
  var inputClosed = false
  try:
    p.inputHandle().setNonBlocking()
    p.outputHandle().setNonBlocking()
    p.errorHandle().setNonBlocking()

    var inputOffset = 0
    var stdoutEof = false
    var stderrEof = false
    let deadline = getMonoTime() + initDuration(milliseconds = max(0, timeoutMs))

    if input.len == 0:
      p.closeInput(inputClosed)

    while true:
      if timeoutMs >= 0 and getMonoTime() > deadline:
        p.stopProcess()
        result.timedOut = true
        result.exitCode = -1
        return

      if stdoutEof and stderrEof and inputClosed:
        break

      var readfds: TFdSet = default(TFdSet)
      var writefds: TFdSet = default(TFdSet)
      FD_ZERO(readfds)
      FD_ZERO(writefds)

      var maxFd = 0
      if not stdoutEof:
        let fd = cint(p.outputHandle())
        FD_SET(fd, readfds)
        maxFd = max(maxFd, fd.int)
      if not stderrEof:
        let fd = cint(p.errorHandle())
        FD_SET(fd, readfds)
        maxFd = max(maxFd, fd.int)
      if not inputClosed:
        let fd = cint(p.inputHandle())
        FD_SET(fd, writefds)
        maxFd = max(maxFd, fd.int)

      var tv = Timeval(tv_sec: posix.Time(0), tv_usec: Suseconds(DefaultProcessPollMs * 1000))
      let ready = posix.select(cint(maxFd + 1), addr readfds, addr writefds, nil, addr tv)
      if ready < 0:
        let err = osLastError().int32
        if err == EINTR:
          continue
        p.stopProcess()
        result.exitCode = -1
        return

      if not inputClosed and FD_ISSET(cint(p.inputHandle()), writefds) != 0:
        if not writePipe(p.inputHandle(), input, inputOffset):
          p.closeInput(inputClosed)
        elif inputOffset >= input.len:
          p.closeInput(inputClosed)

      if not stdoutEof and FD_ISSET(cint(p.outputHandle()), readfds) != 0:
        if not readPipe(p.outputHandle(), result.output, stdoutEof, maxOutputBytes, true):
          p.stopProcess()
          result.outputExceeded = true
          result.exitCode = -1
          return

      if not stderrEof and FD_ISSET(cint(p.errorHandle()), readfds) != 0:
        if not readPipe(p.errorHandle(), result.errorOutput, stderrEof, maxErrorBytes, false):
          stderrEof = true

      if p.peekExitCode() != -1:
        if not readPipe(p.outputHandle(), result.output, stdoutEof, maxOutputBytes, true):
          result.outputExceeded = true
          result.exitCode = -1
          return
        discard readPipe(p.errorHandle(), result.errorOutput, stderrEof, maxErrorBytes, false)

    result.exitCode = p.waitForPipedExit()
  finally:
    if p != nil:
      p.closeInput(inputClosed)
      p.close()

proc runShellCapture*(command: string;
                      input = "";
                      timeoutMs = DefaultProcessTimeoutMs;
                      maxOutputBytes = DefaultProcessMaxOutputBytes): tuple[output: string, exitCode: int] =
  ## Bounded replacement for osproc.execCmdEx: runs `command` through
  ## /bin/sh -c and captures stdout with stderr appended after it.
  let res = runProcessPiped("/bin/sh", @["-c", command], input = input,
                            timeoutMs = timeoutMs, maxOutputBytes = maxOutputBytes,
                            maxErrorBytes = 65536)
  var output = res.output
  output.add(res.errorOutput)
  (output, res.exitCode)

proc initProcessOutputReader*(p: Process;
                              maxLineBytes = DefaultProcessReaderMaxLineBytes): ProcessOutputReader =
  ## Non-blocking line reader over a process's stdout. Combine with
  ## poStdErrToStdOut to also cover stderr; otherwise stderr must be drained
  ## separately. A line longer than `maxLineBytes` is dropped whole (counted
  ## in `overlongLines`) so the buffer stays bounded whatever the child emits.
  p.outputHandle().setNonBlocking()
  ProcessOutputReader(handle: p.outputHandle(), maxLineBytes: max(1, maxLineBytes))

proc bufferedBytes*(reader: ProcessOutputReader): int =
  ## Bytes of the unterminated line currently held (test/diagnostic seam).
  reader.buffer.len

proc takeLines(reader: var ProcessOutputReader) =
  ## Moves the complete lines out of the buffer, dropping any longer than
  ## maxLineBytes, and drops the unterminated one once it is past that.
  var start = 0
  while true:
    let idx = reader.buffer.find('\n', start)
    if idx == -1:
      break
    if reader.skippingLine:
      # The rest of a line whose head was already thrown away.
      reader.skippingLine = false
    elif idx - start > reader.maxLineBytes:
      # The whole line arrived in one read, newline included.
      inc reader.overlongLines
    else:
      var line = reader.buffer[start ..< idx]
      if line.len > 0 and line[^1] == '\r':
        line.setLen(line.len - 1)
      reader.lines.add(line)
    start = idx + 1
  if start > 0:
    reader.buffer = reader.buffer[start .. ^1]
  if reader.buffer.len > reader.maxLineBytes:
    if not reader.skippingLine:
      inc reader.overlongLines
    reader.skippingLine = true
    reader.buffer = ""

proc fill(reader: var ProcessOutputReader) =
  ## Reads what the pipe holds one chunk at a time, taking the lines out
  ## after each: a child that keeps writing never grows the buffer past
  ## maxLineBytes plus a chunk, however much one call drains.
  var chunk: array[ProcessPipeChunkSize, char]
  while not reader.eof:
    let bytesRead = posix.read(cint(reader.handle), addr chunk[0], chunk.len)
    if bytesRead > 0:
      let oldLen = reader.buffer.len
      reader.buffer.setLen(oldLen + bytesRead.int)
      copyMem(addr reader.buffer[oldLen], addr chunk[0], bytesRead.int)
      reader.takeLines()
    elif bytesRead == 0:
      reader.eof = true
    else:
      let err = osLastError().int32
      if err != EAGAIN and err != EWOULDBLOCK and err != EINTR:
        reader.eof = true
      break

proc readAvailableLines*(reader: var ProcessOutputReader): seq[string] =
  ## Returns the complete lines available right now without blocking.
  ## After EOF the unterminated tail (if any) is returned as a final line.
  ## A line longer than maxLineBytes is never returned, not even its head:
  ## the whole line is gone.
  reader.fill()
  swap(result, reader.lines)
  if reader.eof and reader.buffer.len > 0:
    if not reader.skippingLine:
      result.add(reader.buffer)
    reader.buffer = ""

proc writeInputDrainingOutput*(p: Process;
                               input: openArray[uint8];
                               reader: var ProcessOutputReader;
                               timeoutMs = DefaultProcessTimeoutMs): tuple[timedOut: bool, inputWritten: bool] =
  ## Streams `input` into p's stdin while draining p's stdout into `reader`,
  ## so neither side can block forever on a full pipe. Closes stdin when the
  ## input has been written or the child stops accepting it. Intended for
  ## processes started with poStdErrToStdOut and a ProcessOutputReader.
  var inputClosed = false
  p.inputHandle().setNonBlocking()
  var inputOffset = 0
  let deadline = getMonoTime() + initDuration(milliseconds = max(0, timeoutMs))
  try:
    while inputOffset < input.len:
      if timeoutMs >= 0 and getMonoTime() > deadline:
        result.timedOut = true
        return

      reader.fill()

      if p.peekExitCode() != -1:
        reader.fill()
        return

      var readfds: TFdSet = default(TFdSet)
      var writefds: TFdSet = default(TFdSet)
      FD_ZERO(readfds)
      FD_ZERO(writefds)
      var maxFd = 0
      if not reader.eof:
        let fd = cint(reader.handle)
        FD_SET(fd, readfds)
        maxFd = max(maxFd, fd.int)
      let inFd = cint(p.inputHandle())
      FD_SET(inFd, writefds)
      maxFd = max(maxFd, inFd.int)

      var tv = Timeval(tv_sec: posix.Time(0), tv_usec: Suseconds(DefaultProcessPollMs * 1000))
      let ready = posix.select(cint(maxFd + 1), addr readfds, addr writefds, nil, addr tv)
      if ready < 0:
        let err = osLastError().int32
        if err == EINTR:
          continue
        return

      if FD_ISSET(inFd, writefds) != 0:
        if not writePipeBytes(p.inputHandle(), input, inputOffset):
          return
    result.inputWritten = true
  finally:
    p.closeInput(inputClosed)
